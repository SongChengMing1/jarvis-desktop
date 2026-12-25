export function copyButton(label: string, source: string | (() => string), className = '') {
  const button = document.createElement('button');
  button.type = 'button';
  if (className) button.className = className;
  button.setAttribute('aria-live', 'polite');
  button.textContent = label;
  button.onclick = async () => {
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(typeof source === 'string' ? source : source());
      button.textContent = '已复制';
      button.classList?.add('ok-flash');
    } catch {
      button.textContent = '复制失败';
    }
    window.setTimeout(() => {
      button.textContent = label;
      button.classList?.remove('ok-flash');
      button.disabled = false;
    }, 1500);
  };
  return button;
}
