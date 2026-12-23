import { mountBreakPlay } from './break-play.js';
import { mountDataLab } from './data-lab.js';
import { mountEvidenceLab } from './evidence-lab.js';

mountDataLab(document.getElementById('lab-model'));
mountBreakPlay(document.getElementById('lab-worker'));
mountEvidenceLab(document.getElementById('lab-evidence'));

const switches = document.querySelectorAll('.lab-switch button');
for (const button of switches) {
  button.addEventListener('click', () => {
    for (const choice of switches) {
      choice.setAttribute('aria-pressed', String(choice === button));
      document.getElementById(choice.getAttribute('aria-controls')).hidden = choice !== button;
    }
  });
}
