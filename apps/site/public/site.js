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

function initScenes() {
  const list = $('.choices');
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

  function showLinkedScene(behavior = 'auto') {
    const index = tabs.findIndex(tab => tab.hash === location.hash);
    if (index < 0) return;
    select(index);
    tabs[index].focus({ preventScroll: true });
    $('#scenes').scrollIntoView({ behavior });
  }

  document.querySelectorAll('.index-point').forEach(link => {
    link.addEventListener('click', event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (location.hash !== link.hash) history.pushState(null, '', link.hash);
      showLinkedScene();
    });
  });
  window.addEventListener('hashchange', () => showLinkedScene());
  const initial = tabs.findIndex(tab => tab.hash === location.hash);
  select(Math.max(initial, 0));
  // Native fragment navigation targets just the article. Keep the chooser visible above it.
  if (initial >= 0) {
    window.addEventListener('pageshow', () => requestAnimationFrame(() => showLinkedScene('instant')), { once: true });
  }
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
  accept.addEventListener('click', () => {
    const accepted = preference.classList.toggle('accepted');
    preference.textContent = accepted ? $('.suggestion q').textContent : pending;
    accept.classList.toggle('revert', accepted);
    accept.querySelector('span').textContent = accepted ? '撤销确认' : '确认偏好';
    accept.querySelector('use').setAttribute('href', accepted ? '#arrow' : '#check');
    revealResult(preference);
  });

  const topics = [...document.querySelectorAll('.topics button')];
  const translate = $('#translate');
  let translated = false;
  function showReading(topic) {
    topics.forEach(button => {
      const entry = document.getElementById(button.getAttribute('aria-controls'));
      button.setAttribute('aria-pressed', String(button === topic));
      entry.hidden = button !== topic;
      entry.querySelector('[lang="en"]').hidden = translated;
      entry.querySelector('[lang="zh-CN"]').hidden = !translated;
    });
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
        $('#citation-status').textContent = '已定位到云岬步道.md 第 ' + number + ' 行，' + line.lastChild.textContent;
        revealResult(line);
      }
    });
    if (close) $('#citation-status').textContent = '已取消行号高亮';
  }));
}

initNavigation();
initDrawing();
initScenes();
initExamples();
document.documentElement.classList.add('ready');
