// @savalet doc_id=d_local_tarjan_code
// @savalet title=Tarjan 强连通分量示例代码
// @savalet workspace_id=ws_savalet
// @savalet visibility=ws:savalet
// @savalet source_type=code
// @savalet published_at=2026-11-05T08:00:00Z
// @savalet updated_at=2026-11-16T09:00:00Z
// @savalet tags=["算法","图论","Tarjan"]

/**
 * 有向图强连通分量（SCC）的 Tarjan 实现。
 *
 * 核心变量：
 * - dfn[u]：节点 u 在 DFS 中被访问到的次序；
 * - low[u]：从 u 出发能回溯到的最小 dfn；
 * - stack：当前递归路径上的节点栈；
 * - inStack[u]：节点 u 是否仍在栈中。
 */
export interface Graph {
  /** 邻接表，下标从 0 开始。 */
  adjacency: number[][];
}

export interface SccResult {
  /** 每个节点所属的强连通分量编号，从 1 开始。 */
  componentOf: number[];
  /** 每个强连通分量包含的节点。 */
  components: number[][];
}

/**
 * 在 O(V + E) 时间内求出全部强连通分量。
 * 只需要一次 DFS，因此比“对每个点做一次可达性搜索”的 O(V * E) 做法快得多。
 */
export function findStronglyConnectedComponents(graph: Graph): SccResult {
  const n = graph.adjacency.length;
  const dfn = new Array<number>(n).fill(0);
  const low = new Array<number>(n).fill(0);
  const inStack = new Array<boolean>(n).fill(false);
  const stack: number[] = [];
  const componentOf = new Array<number>(n).fill(0);
  const components: number[][] = [];
  let timer = 0;

  const dfs = (u: number): void => {
    timer += 1;
    dfn[u] = timer;
    low[u] = timer;
    stack.push(u);
    inStack[u] = true;

    for (const v of graph.adjacency[u] ?? []) {
      if (dfn[v] === 0) {
        dfs(v);
        low[u] = Math.min(low[u], low[v]);
      } else if (inStack[v]) {
        low[u] = Math.min(low[u], dfn[v]);
      }
    }

    // low[u] === dfn[u] 说明 u 是当前强连通分量中最早被访问的节点。
    if (low[u] === dfn[u]) {
      const component: number[] = [];
      while (true) {
        const v = stack.pop();
        if (v === undefined) {
          throw new Error("Tarjan stack underflow");
        }
        inStack[v] = false;
        componentOf[v] = components.length + 1;
        component.push(v);
        if (v === u) break;
      }
      components.push(component);
    }
  };

  for (let u = 0; u < n; u += 1) {
    if (dfn[u] === 0) dfs(u);
  }

  return { componentOf, components };
}

/**
 * 统计“被其他所有节点可达”的节点数量（“受欢迎的牛”问题的核心判断）。
 * 缩点后，只有出度为 0 的强连通分量可能是答案；若这样的分量多于一个，答案为 0。
 */
export function countPopularNodes(graph: Graph): number {
  const { componentOf, components } = findStronglyConnectedComponents(graph);
  const outDegree = new Array<number>(components.length + 1).fill(0);

  graph.adjacency.forEach((neighbors, u) => {
    for (const v of neighbors) {
      if (componentOf[u] !== componentOf[v]) {
        outDegree[componentOf[u]] += 1;
      }
    }
  });

  const zeroOutComponents = outDegree
    .map((degree, index) => ({ degree, index }))
    .filter((item) => item.index > 0 && item.degree === 0);

  if (zeroOutComponents.length !== 1) return 0;
  return components[zeroOutComponents[0].index - 1]?.length ?? 0;
}
