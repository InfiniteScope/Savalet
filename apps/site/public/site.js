// The page only uses the examples in the document. All changes are in memory.
const $ = selector => document.querySelector(selector);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function initNavigation() {
  const nav = $('#nav');
  const menu = $('.menu');
  const links = [...nav.querySelectorAll('a'), $('.beta-link')];
  const sections = links.map(link => $(link.hash));
  const header = $('.masthead');

  function setMenu(open) {
    nav.classList.toggle('open', open);
    menu.setAttribute('aria-expanded', String(open));
    if (open) nav.querySelector('a').focus({ preventScroll: true });
  }

  menu.addEventListener('click', () => setMenu(!nav.classList.contains('open')));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && nav.classList.contains('open')) {
      setMenu(false);
      menu.focus();
    }
  });
  document.addEventListener('click', event => {
    if (!menu.contains(event.target) && nav.classList.contains('open')) setMenu(false);
  });
  document.addEventListener('focusin', event => {
    if (!header.contains(event.target) && nav.classList.contains('open')) setMenu(false);
  });
  matchMedia('(max-width: 780px)').addEventListener('change', () => setMenu(false));

  let current;
  function updateNavigation() {
    const atEnd = window.scrollY + innerHeight >= document.documentElement.scrollHeight - 3;
    const cut = header.offsetHeight + innerHeight * .23;
    let next = sections.length - 1;
    while (!atEnd && next > 0 && sections[next].getBoundingClientRect().top > cut) next--;
    if (next === current) return;
    links[current]?.removeAttribute('aria-current');
    links[next]?.setAttribute('aria-current', 'location');
    current = next;
  }
  window.addEventListener('scroll', updateNavigation, { passive: true });
  window.addEventListener('resize', updateNavigation);
  window.addEventListener('pageshow', updateNavigation);
  updateNavigation();
}

function initDrawing() {
  const figure = $('#instrument');
  const toggle = $('#view-toggle');
  const ink = $('#ink');
  let timer;
  function setView(enabled) {
    figure.classList.toggle('blueprint', enabled);
    toggle.setAttribute('aria-pressed', String(enabled));
    if (reducedMotion.matches) return;
    clearTimeout(timer);
    figure.classList.add('scanning');
    timer = setTimeout(() => figure.classList.remove('scanning'), 590);
  }

  toggle.disabled = true;
  function ready() {
    ink.hidden = false;
    toggle.disabled = false;
  }
  if (ink.complete) {
    if (ink.naturalWidth) ready();
    else toggle.hidden = true;
  } else {
    ink.addEventListener('load', ready, { once: true });
    ink.addEventListener('error', () => { toggle.hidden = true; }, { once: true });
  }
  toggle.addEventListener('click', () => setView(!figure.classList.contains('blueprint')));
}

function initTabs(section, list, onSelect) {
  const tabs = [...list.querySelectorAll('a')];
  const panels = tabs.map(tab => $(tab.hash));
  const stacked = matchMedia('(max-width: 900px)');
  list.setAttribute('role', 'tablist');
  function setOrientation() {
    list.setAttribute('aria-orientation', stacked.matches ? 'horizontal' : 'vertical');
  }
  setOrientation();
  stacked.addEventListener('change', setOrientation);

  function select(active, updateURL = false) {
    tabs.forEach((tab, index) => {
      tab.setAttribute('aria-selected', String(index === active));
      tab.tabIndex = index === active ? 0 : -1;
      panels[index].hidden = index !== active;
    });
    onSelect?.(active, tabs.length);
    if (updateURL && location.hash !== tabs[active].hash) {
      history.replaceState(null, '', tabs[active].hash);
    }
  }

  tabs.forEach((tab, index) => {
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panels[index].id);
    panels[index].setAttribute('role', 'tabpanel');
    panels[index].setAttribute('aria-labelledby', tab.id);
    panels[index].tabIndex = 0;
    tab.addEventListener('click', event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      select(index, true);
    });
    tab.addEventListener('keydown', event => {
      const previous = stacked.matches ? 'ArrowLeft' : 'ArrowUp';
      const next = stacked.matches ? 'ArrowRight' : 'ArrowDown';
      const to = {
        [previous]: (index + tabs.length - 1) % tabs.length,
        [next]: (index + 1) % tabs.length,
        Home: 0, End: tabs.length - 1, ' ': index,
      }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      select(to, true);
      tabs[to].focus();
    });
  });

  function showLinkedTab(behavior = 'auto') {
    const index = tabs.findIndex(tab => tab.hash === location.hash);
    if (index < 0) return;
    select(index);
    if (behavior !== 'instant') tabs[index].focus({ preventScroll: true });
    section.scrollIntoView({ behavior });
  }

  document.querySelectorAll('a[href^="#"]').forEach(link => {
    if (list.contains(link) || !tabs.some(tab => tab.hash === link.hash)) return;
    link.addEventListener('click', event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (location.hash !== link.hash) history.pushState(null, '', link.hash);
      showLinkedTab();
    });
  });
  window.addEventListener('hashchange', () => showLinkedTab());
  const initial = tabs.findIndex(tab => tab.hash === location.hash);
  select(Math.max(initial, 0));
  // Native fragment navigation targets just the article. Keep the chooser visible above it.
  if (initial >= 0) {
    window.addEventListener('pageshow', () => requestAnimationFrame(() => showLinkedTab('instant')), { once: true });
  }
  return delta => {
    const next = tabs[tabs.findIndex(tab => tab.tabIndex === 0) + delta];
    if (!next) return;
    next.click();
    next.focus({ preventScroll: true });
    section.scrollIntoView();
  };
}

function initGuide() {
  const prev = $('#prev-step');
  const next = $('#next-step');
  const move = initTabs($('#guide'), $('.chapters'), (index, count) => {
    prev.disabled = index === 0;
    next.disabled = index === count - 1;
    $('#step-no').textContent = (index + 1) + ' / ' + count;
  });
  prev.addEventListener('click', () => move(-1));
  next.addEventListener('click', () => move(1));
  const copy = $('#copy-note');
  copy.addEventListener('click', async () => {
    const note = $('#sample-text');
    try {
      await navigator.clipboard.writeText(note.textContent);
      copy.textContent = '已复制';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(note);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      copy.textContent = '已选中，请手动复制';
    }
  });
}

function initExamples() {
  function revealResult(target) {
    if (target.getBoundingClientRect().bottom > innerHeight) {
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  const accept = $('#accept');
  const preference = $('#preference');
  const pending = preference.textContent;
  const remember = $('#remember');
  const save = $('#save-reading');
  const notes = new Set();
  function updateTalk() {
    const habits = [];
    const prior = accept.getAttribute('aria-pressed') === 'true';
    const keep = remember.getAttribute('aria-pressed') === 'true';
    if (prior) habits.push(preference.textContent);
    if (keep) habits.push($('#recap q').textContent);
    $('#opening').textContent = prior
      ? '开场 · 新版写着 14 天，为什么 Agent 坚持说 7 天？'
      : '开场 · 比较整本手册与按需检索。';
    $('#research').hidden = !notes.size;
    $('#research').textContent = notes.size ? '资料 · ' + [...notes].join('、') + '。' : '';
    $('#next-brief').textContent = habits.join('') + (keep ? '' : '新建议待确认。');
  }
  remember.addEventListener('click', () => {
    const keep = remember.getAttribute('aria-pressed') !== 'true';
    remember.setAttribute('aria-pressed', String(keep));
    remember.textContent = keep ? '撤销确认' : '记住这个习惯';
    updateTalk();
    revealResult($('#next-brief'));
  });
  accept.addEventListener('click', () => {
    const accepted = preference.classList.toggle('accepted');
    preference.textContent = accepted ? $('.suggestion q').textContent : pending;
    accept.classList.toggle('revert', accepted);
    accept.querySelector('span').textContent = accepted ? '撤销确认' : '确认偏好';
    accept.querySelector('use').setAttribute('href', accepted ? '#arrow' : '#check');
    accept.setAttribute('aria-pressed', String(accepted));
    updateTalk();
    revealResult(preference);
  });

  const topics = [...document.querySelectorAll('.topics button')];
  const translate = $('#translate');
  let translated = false;
  function showNote() {
    const { note } = $('#reading > div:not([hidden])').dataset;
    const saved = notes.has(note);
    save.setAttribute('aria-pressed', String(saved));
    save.textContent = saved ? '移出示例库' : '存入示例库';
    $('#saved-note').textContent = (saved ? '已入库' : '保存位置') + ' · 技术交流会 / ' + note + '.md';
  }
  save.addEventListener('click', () => {
    const { note } = $('#reading > div:not([hidden])').dataset;
    if (notes.has(note)) notes.delete(note);
    else notes.add(note);
    showNote();
    updateTalk();
    revealResult($('#saved-note'));
  });
  showNote();
  function showReading(topic) {
    topics.forEach(button => {
      const entry = document.getElementById(button.getAttribute('aria-controls'));
      button.setAttribute('aria-pressed', String(button === topic));
      entry.hidden = button !== topic;
      entry.querySelector('[lang="en"]').hidden = translated;
      entry.querySelector('[lang="zh-CN"]').hidden = !translated;
    });
    showNote();
    translate.querySelector('span').textContent = translated ? '查看原文' : '查看译文';
  }
  topics.forEach(button => button.addEventListener('click', () => {
    showReading(button);
    revealResult($('#reading'));
  }));
  translate.addEventListener('click', () => {
    translated = !translated;
    showReading($('.topics [aria-pressed="true"]'));
  });

  const citations = document.querySelectorAll('.cite');
  citations.forEach(button => button.addEventListener('click', () => {
    const close = button.getAttribute('aria-pressed') === 'true';
    citations.forEach(cite => {
      const active = !close && cite === button;
      const line = document.getElementById(cite.getAttribute('aria-controls'));
      cite.setAttribute('aria-pressed', String(active));
      line.classList.toggle('marked', active);
      if (active) {
        const number = Number(line.querySelector('b').textContent);
        $('#citation-status').textContent = '已定位到' + $('#source-file').textContent + ' 第 ' + number + ' 行，' + line.lastChild.textContent;
        revealResult(line);
      }
    });
    if (close) $('#citation-status').textContent = '已取消行号高亮';
  }));
}

// Use the same-origin, anonymous release index. Never follow a URL from it.
async function initDownloads() {
  const status = $('#release-status');
  const repo = $('#repo');
  const version = $('.version');
  let catalog;
  try {
    const response = await fetch('./releases.json', { credentials: 'omit' });
    if (!response.ok) throw Error();
    catalog = await response.json();
    if (typeof catalog.public !== 'boolean' || !Array.isArray(catalog.releases)) throw Error();
  } catch {
    status.textContent = '暂时无法读取版本。请稍后刷新，或在仓库公开后查看 GitHub Releases。';
    document.querySelectorAll('[data-build] span').forEach(label => label.textContent = '状态未知');
    return;
  }
  if (!catalog.public) {
    version.hidden = false;
    status.textContent = '0.2.0 Beta 尚未发布。当前 GitHub 仓库仅限受邀成员访问。';
    return;
  }
  $('#releases').hidden = false;
  for (const release of catalog.releases) {
    const v = release?.version;
    if (typeof v !== 'string' || !/^\d+\.\d+\.\d+$/.test(v) ||
        typeof release.preview !== 'boolean' || !Array.isArray(release.files)) continue;
    const files = {
      'win-x64': `Savalet_${v}_x64-setup.exe`,
      'mac-arm64': `Savalet-${v}-macOS-arm64.dmg`,
      'mac-x64': `Savalet-${v}-macOS-x64.dmg`,
      'linux-x64': `Savalet-${v}-Linux-x64.deb`,
      'linux-arm64': `Savalet-${v}-Linux-arm64.deb`,
    };
    for (const link of document.querySelectorAll('[data-build]:not([href])')) {
      const filename = files[link.dataset.build];
      if (!release.files.includes(filename)) continue;
      link.href = `${repo.href}/releases/download/v${v}/${filename}`;
      link.title = filename;
      link.setAttribute('aria-label', '下载 ' + filename + (release.preview ? ' 预发布版' : ''));
      if (version.hidden) {
        version.textContent = v;
        if (release.preview) version.appendChild(document.createElement('span')).textContent = 'β';
        version.hidden = false;
      }
      link.querySelector('span').textContent = (release.preview ? '预发布 ' : '') + v + ' ↓';
    }
  }
  status.textContent = $('[data-build][href]')
    ? '选择处理器下载。标有「预发布」的版本适合尝鲜，安装前请备份。'
    : '仓库已公开，桌面安装包尚未发布。';
}

initNavigation();
initDrawing();
initTabs($('#scenes'), $('.choices'));
initGuide();
initDownloads();
initExamples();
document.documentElement.classList.add('ready');
