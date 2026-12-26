// Only injected into the main window. Mark the root before the workbench renders.
(() => {
  document.addEventListener("readystatechange", () => {
    document.documentElement.setAttribute("data-macos-titlebar", "");
  }, { once: true });

  // Tauri's drag-region handler consumes eligible presses and hands them to AppKit.
  // For a very quick drag, WebKit can deliver the release before AppKit takes over.
  let press;
  const cancel = () => { press = undefined; };
  window.addEventListener("blur", cancel);
  document.addEventListener("pointercancel", cancel, true);
  document.addEventListener("keydown", e => { if (e.key === "Escape") cancel(); }, true);
  document.addEventListener("mousedown", e => {
    cancel();
    if (e.isTrusted && e.button === 0 && e.detail === 1 && !e.ctrlKey && e.target instanceof Element &&
        e.target.closest("[data-tauri-drag-region]") && !e.target.closest("button, a, input, select, textarea")) {
      press = e;
    }
  }, true);
  document.addEventListener("mouseup", e => {
    const down = press;
    cancel();
    // defaultPrevented is set by Tauri on the bubble phase, after our capture listener.
    if (!down?.defaultPrevented || !e.isTrusted || e.button !== 0) return;
    const dx = e.screenX - down.screenX;
    const dy = e.screenY - down.screenY;
    // AppKit already moved the frame if screen and client deltas differ.
    if (Math.hypot(dx, dy) < 4 || Math.abs(dx - (e.clientX - down.clientX)) > 1 ||
        Math.abs(dy - (e.clientY - down.clientY)) > 1) return;
    window.__TAURI_INTERNALS__.invoke("finish_titlebar_drag", {
      origin: [down.screenX - down.clientX, down.screenY - down.clientY],
      delta: [dx, dy],
    }).catch(error => console.warn("Could not finish window drag", error));
  }, true);
})();
