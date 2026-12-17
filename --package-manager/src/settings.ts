import { listen } from '@tauri-apps/api/event';

type Section = 'models' | 'feeds' | 'horizon';
const dialog = document.querySelector<HTMLDialogElement>('#settingsDialog');

function selectSection(section: Section) {
  document.querySelectorAll<HTMLButtonElement>('#settingsNav button').forEach(button => {
    const selected = button.dataset.section === section;
    button.setAttribute('aria-pressed', String(selected));
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  });
  dialog.scrollTop = 0;
}

export function openSettings(section: Section = 'models') {
  if (!dialog.open) {
    dialog.dispatchEvent(new Event('prepare-settings'));
    dialog.showModal();
  }
  selectSection(section);
}

export function setupSettings(native: boolean, toast: (message: string) => void) {
  document.getElementById('openSettings').onclick = () => openSettings();
  document.getElementById('closeSettings').onclick = () => dialog.close();
  document.querySelectorAll<HTMLButtonElement>('#settingsNav button').forEach(button => {
    button.onclick = () => selectSection(button.dataset.section as Section);
  });
  if (native) void listen('open-settings', () => openSettings()).catch(() => toast('托盘设置入口不可用'));
}
