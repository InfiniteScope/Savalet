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
