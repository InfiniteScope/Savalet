/** xterm 生命周期使用 appendChild、textContent 和 remove 管理动态样式。 */
export function terminalSheet(): Comment {
  const marker = document.createComment("terminal stylesheet");
  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets.push(sheet);
  Object.defineProperty(marker, "textContent", {
    set(css: string) { sheet.replaceSync(css); },
  });
  marker.remove = () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== sheet);
    marker.parentNode?.removeChild(marker);
  };
  return marker;
}

/** xterm 6 only calls this for computed cell colours. Never evaluate a style attribute from PTY data. */
export function terminalCellColor(cell: HTMLElement, declaration: string) {
  if (declaration.startsWith("color:")) cell.style.color = declaration.slice(6);
  else if (declaration.startsWith("background-color:")) cell.style.backgroundColor = declaration.slice(17);
}
