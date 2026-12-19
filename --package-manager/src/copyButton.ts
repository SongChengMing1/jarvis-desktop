export function copyButton(label: string, source: string | (() => string)) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = async () => {
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(typeof source === 'string' ? source : source());
      button.textContent = '已复制';
    } catch {
      button.textContent = '复制失败，请手动选择';
    }
    window.setTimeout(() => {
      button.textContent = label;
      button.disabled = false;
    }, 1500);
  };
  return button;
}
