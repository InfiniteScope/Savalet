use super::*;
use savalet_protocol::WorkspaceIndexOverride;
use std::sync::Mutex;

struct Recording {
    space: &'static str,
    dim: usize,
    inputs: Mutex<Vec<String>>,
    keep: Mutex<Option<usize>>,
}

impl Recording {
    fn new(space: &'static str, dim: usize) -> Arc<Self> {
        Arc::new(Self {
            space,
            dim,
            inputs: Mutex::default(),
            keep: Mutex::default(),
        })
    }

    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.inputs.lock().unwrap())
    }
}

impl EmbeddingProvider for Recording {
    fn dimensions(&self) -> usize {
        self.dim
    }

    fn space_id(&self) -> Option<&str> {
        Some(self.space)
    }

    fn embed(&self, _: &str) -> Result<Vec<f32>, IndexError> {
        panic!("no extra retry")
    }

    fn embed_batch_slots(&self, texts: &[&str]) -> Result<Vec<Option<Vec<f32>>>, IndexError> {
        let mut calls = self.inputs.lock().unwrap();
        let mut slots = Vec::new();
        for (i, text) in texts.iter().enumerate() {
            calls.push(text.to_string());
            let keep = self
                .keep
                .lock()
                .unwrap()
                .is_none_or(|n| i % 2 == 0 && i / 2 < n);
            slots.push(keep.then(|| vec![text.as_bytes()[0] as f32; self.dim]));
        }
        Ok(slots)
    }
}

struct Import {
    _dir: TempDir,
    root: WorkspaceRoot,
    index: SqliteIndex,
}

impl Import {
    fn new(model: Arc<Recording>) -> Self {
        let dir = TempDir::new("rebuild");
        let root = WorkspaceRoot {
            workspace_id: "notes".into(),
            root_path: dir.path.join("notes"),
            visibility: "owner-private".into(),
        };
        write(
            &root.root_path.join("input.md"),
            "alpha\n---\nbravo\n---\ncharlie",
        );
        let catalog =
            Arc::new(SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap());
        catalog
            .register_workspace(&root, ProcessingDepth::DeepIndex)
            .unwrap();
        let index = SqliteIndex::with_embedding(catalog, model)
            .unwrap()
            .with_chunking_config(ChunkingConfig {
                smart_chunk: false,
                chunk_separator: "---".into(),
                chunk_overlap_chars: 0,
                ..Default::default()
            });
        Self {
            _dir: dir,
            root,
            index,
        }
    }

    fn scan(&self) -> FileRecord {
        self.index
            .catalog
            .scan_workspace_detailed(&self.root, ScanMode::Full)
            .unwrap()
            .changed_files
            .pop()
            .unwrap()
    }

    fn rebuild(&self) -> Vec<(usize, usize, bool)> {
        let mut events = Vec::new();
        for (_, result) in
            self.index
                .index_files_with_progress(&self.root, &[self.scan()], |a, b, c| {
                    events.push((a, b, c))
                })
        {
            result.unwrap();
        }
        events
    }

    fn stored(&self) -> Vec<(String, f32)> {
        let conn = self.index.catalog.conn().unwrap();
        let mut stmt = conn.prepare(
            "SELECT text, vector FROM chunks c JOIN chunk_vectors v ON v.chunk_id=c.id ORDER BY chunk_index"
        ).unwrap();
        stmt.query_map([], |row| {
            let blob: Vec<u8> = row.get(1)?;
            Ok((row.get(0)?, blob_to_vector(&blob).unwrap()[0]))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
    }
}

#[test]
fn partial_rebuild_preserves_successes_and_fills_only_holes_in_original_order() {
    let model = Recording::new("a", 2);
    let import = Import::new(model.clone());
    *model.keep.lock().unwrap() = Some(2);
    assert_eq!(import.rebuild().last(), Some(&(2, 3, true)));
    assert_eq!(model.take(), ["alpha", "bravo", "charlie"]);
    let partial = import.stored();
    assert_eq!(partial, [("alpha".into(), 97.), ("charlie".into(), 99.)]);
    *model.keep.lock().unwrap() = Some(0);
    assert_eq!(import.rebuild().last(), Some(&(0, 1, true)));
    assert_eq!(model.take(), ["bravo"]);
    assert_eq!(import.stored(), partial);
    *model.keep.lock().unwrap() = None;
    assert_eq!(import.rebuild().last(), Some(&(1, 1, false)));
    assert_eq!(model.take(), ["bravo"]);
    assert_eq!(import.stored()[1], ("bravo".into(), 98.));
    assert!(import.rebuild().is_empty());
    assert!(model.take().is_empty());
    assert_eq!(import.stored().len(), 3);
}

#[test]
fn invalid_entries_are_repaired_and_a_new_revision_never_inherits_old_results() {
    let model = Recording::new("a", 2);
    let import = Import::new(model.clone());
    import.rebuild();
    model.take();
    for assignment in [
        "space_id=''",
        "space_id='other'",
        "dim=1",
        "vector=x'0000'",
        "vector=x'0000807F0000803F'",
    ] {
        import.index.catalog.conn().unwrap().execute(
            &format!("UPDATE chunk_vectors SET {assignment} WHERE chunk_id IN (SELECT id FROM chunks WHERE chunk_index=1)"),
            [],
        ).unwrap();
        import.rebuild();
        assert_eq!(model.take(), ["bravo"]);
    }
    import
        .index
        .catalog
        .conn()
        .unwrap()
        .execute("UPDATE chunks SET text='stale' WHERE chunk_index=1", [])
        .unwrap();
    import.rebuild();
    assert_eq!(model.take(), ["bravo"]);
    let before = import.scan();
    write(
        &import.root.root_path.join("input.md"),
        "alpha\n---\nbravo\n---\ndelta",
    );
    assert!(matches!(
        import.index.index_file(&import.root, &before),
        Err(IndexError::StaleContent(_))
    ));
    assert!(model.take().is_empty());
    import.rebuild();
    assert_eq!(model.take(), ["alpha", "bravo", "delta"]);
    assert_eq!(import.stored()[2], ("delta".into(), 100.));
}

#[test]
fn rebinds_never_relabel_vectors_and_exclusions_do_not_trigger_calls() {
    let a = Recording::new("one", 2);
    let import = Import::new(a.clone());
    import.rebuild();
    let index = &import.index;
    let file = import.scan();
    let binding = index.embedding();
    let doc = index.prepare_file(&import.root, &file, &binding).unwrap();
    let b = Recording::new("two", 2);
    index.replace_embedding(Some(b.clone()), false).unwrap();
    index.commit_file(doc, &binding, || true).unwrap();
    assert!(import.stored().is_empty());
    import.rebuild();
    assert_eq!(b.take().len(), 3);
    let c = Recording::new("two", 3);
    index.replace_embedding(Some(c.clone()), false).unwrap();
    import.rebuild();
    assert_eq!(c.take().len(), 3);
    index
        .configure(&IndexConfigureParams {
            chunking: None,
            embedding: None,
            workspace_overrides: vec![WorkspaceIndexOverride {
                workspace_id: import.root.workspace_id.clone(),
                embed_enabled: Some(false),
                chunking: None,
            }],
        })
        .unwrap();
    write(&import.root.root_path.join("input.md"), "revised");
    import.rebuild();
    assert!(c.take().is_empty());
    assert!(import.stored().is_empty());
}
