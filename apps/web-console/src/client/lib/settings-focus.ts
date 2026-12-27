// Ctrl+, can dismiss the popover that owns focus. Capture the original control
// and its trigger before either the loading dialog or Settings takes focus.
export function captureSettingsFocus(dialog: HTMLElement): () => void {
  const previous = document.activeElement;
  const popover = previous?.closest('[role="dialog"][id]');
  const trigger = popover?.id
    ? document.querySelector<HTMLButtonElement>(`button[aria-controls~="${CSS.escape(popover.id)}"]`)
    : null;
  return () => {
    const focused = document.activeElement;
    if (focused && focused !== document.body && !dialog.contains(focused)) return;
    const target = previous?.isConnected ? previous : trigger;
    if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true });
  };
}

// Some settings appear after an async read (installed plugins, storage or desktop state).
// Observe only the current panel, and never take focus back after the user moves on.
export function revealSetting(body: HTMLElement, id: string): () => void {
  let highlighted: HTMLElement | null = null;
  const observer = new MutationObserver(find);
  const deadline = window.setTimeout(stop, 4500);
  const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
  function stop() {
    observer.disconnect();
    window.clearTimeout(deadline);
    for (const event of events) document.removeEventListener(event, stop, true);
  }
  function find() {
    const row = body.querySelector<HTMLElement>(
      id === "modelTab" ? ".v2-mc-subtab.active" : '[data-setting="' + CSS.escape(id) + '"]',
    );
    if (!row || !row.getClientRects().length || row.closest("[data-loading=true]")) return false;
    stop();
    const target = row.querySelector<HTMLElement>(
      "button[aria-pressed=true], [role=switch], input[type=range], .v2-plug-toggle",
    ) ?? row;
    if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    const section = row.closest(".sv-desktop-prefs");
    const anchor = section && section.clientHeight < body.clientHeight ? section : row;
    anchor.scrollIntoView({
      block: anchor.clientHeight > body.clientHeight ? "start" : "nearest",
      inline: "nearest",
    });
    highlighted = row;
    row.classList.add("v2-setting-arrival");
    return true;
  }
  if (!find()) {
    observer.observe(body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["data-loading", "data-setting"],
    });
    for (const event of events) document.addEventListener(event, stop, { capture: true, passive: true });
  }
  return () => { stop(); highlighted?.classList.remove("v2-setting-arrival"); };
}
