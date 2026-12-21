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
  const awaitingReview = $('#next-brief').textContent;
  const nextLinks = document.querySelectorAll('.story-next');
  initTabs($('#scenes'), $('.choices'), index => {
    nextLinks.forEach((link, step) => { link.hidden = step !== index; });
  });

  function updateTalk() {
    const keep = remember.getAttribute('aria-pressed') === 'true';
    $('#opening').textContent = '开场 · ' + preference.textContent;
    $('#research').hidden = !notes.size;
    $('#research').textContent = notes.size ? '参考笔记 · ' + [...notes].join('、') : '';
    $('#next-brief').textContent = keep
      ? '我确认了这条建议。下次准备分享时，换个接入知侍的 Agent，也能按我的习惯先讲实验，再讲原理。'
      : awaitingReview;
  }
  updateTalk();
  remember.addEventListener('click', () => {
    const keep = remember.getAttribute('aria-pressed') !== 'true';
    remember.setAttribute('aria-pressed', String(keep));
    remember.textContent = keep ? '撤销确认' : '记住这个习惯';
    updateTalk();
    revealResult($('#next-brief'));
  });
  accept.addEventListener('click', () => {
    const accepted = preference.classList.toggle('accepted');
    preference.textContent = accepted
      ? '如果把这一年的聊天记录都给 Agent，它会比只看几段关键对话更懂我吗？'
      : pending;
    accept.classList.toggle('revert', accepted);
    accept.querySelector('span').textContent = accepted ? '撤销确认' : '确认偏好';
    accept.querySelector('use').setAttribute('href', accepted ? '#arrow' : '#check');
    accept.setAttribute('aria-pressed', String(accepted));
    updateTalk();
    revealResult(preference);
  });

  const topics = [...document.querySelectorAll('#discovery .topics button')];
  const translate = $('#translate');
  let translated = false;
  function showNote() {
    const { note } = $('#reading > div:not([hidden])').dataset;
    const saved = notes.has(note);
    save.setAttribute('aria-pressed', String(saved));
    save.textContent = saved ? '移出示例库' : '存入示例库';
    $('#saved-note').textContent = (saved ? '已入库' : '保存位置') + ' · 技术分享 / ' + note + '.md';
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
    showReading($('#discovery .topics [aria-pressed="true"]'));
  });

  const formats = document.querySelectorAll('#formats button');
  function showFormat(selected) {
    formats.forEach(button => {
      button.setAttribute('aria-pressed', String(button === selected));
      document.getElementById(button.getAttribute('aria-controls')).hidden = button !== selected;
    });
  }
  showFormat(formats[0]);
  formats.forEach(button => button.addEventListener('click', () => {
    showFormat(button);
    revealResult(document.getElementById(button.getAttribute('aria-controls')));
  }));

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

function enableInstaller(link, filename, tag, preview) {
  const releases = $('#releases').href;
  const notes = releases + '/tag/' + tag;
  const platform = link.firstChild.textContent;
  link.href = releases + '/download/' + tag + '/' + filename;
  link.title = filename;
  link.firstChild.textContent = '下载 ' + platform + ' ↓';
  link.querySelector('span').textContent = (preview ? '预发布 ' : '') + tag.slice(1);
  if (link.dataset.build === 'win-x64') {
    $('#windows-release').href = notes;
    $('#windows-hash').textContent = 'Get-FileHash .\\' + filename + ' -Algorithm SHA256';
  }

  const tools = document.createElement('div');
  tools.className = 'installer-tools';
  const release = document.createElement('a');
  release.href = notes;
  release.textContent = '发布说明与校验';
  release.setAttribute('aria-label', tag + ' 发布说明与校验');
  tools.append(release);
  if (navigator.clipboard?.writeText) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = '复制链接';
    copy.setAttribute('aria-label', '复制链接 ' + filename);
    const result = document.createElement('span');
    result.className = 'sr';
    result.setAttribute('role', 'status');
    let timer;
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(link.href);
        copy.textContent = '已复制 ✓';
        result.className = 'sr';
        result.textContent = '已复制下载链接';
      } catch {
        copy.textContent = '复制链接';
        result.className = '';
        result.textContent = '请右键或长按下载按钮，选择复制链接。';
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        copy.textContent = '复制链接';
        result.className = 'sr';
        result.textContent = '';
      }, 4000);
    });
    tools.append(copy, result);
  }
  link.after(tools);
}

// Use the same-origin, anonymous release index. Never follow a URL from it.
async function initDownloads() {
  const status = $('#release-status');
  const version = $('.version');
  let catalog;
  try {
    const response = await fetch('./releases.json', { credentials: 'omit' });
    if (!response.ok) throw Error();
    catalog = await response.json();
    if (catalog.public !== true || !Array.isArray(catalog.releases)) throw Error();
  } catch {
    status.textContent = '暂时无法读取版本，请稍后刷新。';
    return;
  }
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
      enableInstaller(link, filename, 'v' + v, release.preview);
      if (version.hidden) {
        version.textContent = v;
        if (release.preview) version.appendChild(document.createElement('span')).textContent = 'β';
        version.hidden = false;
      }
    }
  }
  status.textContent = $('[data-build][href]')
    ? '按系统和处理器点击下方下载按钮。升级前请先备份。'
    : '暂未找到可直接下载的安装包。';
}

initNavigation();
initDrawing();
initGuide();
initDownloads();
initExamples();
document.documentElement.classList.add('ready');
