// Asks for the access code (banks-acc/access-code) each time a page opens.
// Load after the Firebase SDKs. Other code can wait with: await window.unlocked
window.unlocked = new Promise((resolve) => {
  const KEY = 'byd-unlocked';
  try {
    if (localStorage.getItem(KEY) === 'yes') return resolve(); // this device already entered the code
  } catch (e) { /* storage blocked: ask for the code */ }

  // a random ID, so attempts from the same browser can be matched
  let deviceId;
  try {
    deviceId = localStorage.getItem('byd-device') || Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    localStorage.setItem('byd-device', deviceId);
  } catch (e) { deviceId = 'unknown'; }

  // saved under access-log. The typed code is never saved.
  async function log(event) {
    try {
      const user = firebase.auth().currentUser;
      await firebase.database().ref('access-log').push({
        event, // 'screen shown', 'wrong code' or 'correct code'
        time: firebase.database.ServerValue.TIMESTAMP,
        user: user?.email || user?.uid || 'not signed in',
        page: location.pathname,
        deviceId,
        device: navigator.userAgent,
        screen: `${screen.width}x${screen.height}`,
        language: navigator.language
      });
    } catch (err) { console.error('Could not save the access log', err); }
  }
  window.addEventListener('DOMContentLoaded', () => {
    const stop = firebase.auth().onAuthStateChanged((user) => {
      if (!user) return;
      stop();
      log('screen shown');
    });
  });

  const box = document.createElement('dialog');
  box.id = 'lock';
  box.innerHTML = `
    <style>
      #lock { box-sizing:border-box; position:fixed; inset:0; margin:auto; height:fit-content; border:0; border-top:8px solid #d91717; border-radius:12px; padding:28px; width:min(340px, 92vw); text-align:center; font-family:'Poppins','Noto Sans Ethiopic',sans-serif; }
      #lock form { display:flex; flex-direction:column; align-items:stretch; gap:12px; margin:0; }
      #lock h2, #lock p { margin:0; text-align:center; }
      #lock p { min-height:1.5em; }
      #lock::backdrop { background:#f5f6f8; }
      #lock input, #lock button { box-sizing:border-box; width:100%; height:46px; margin:0; padding:0 12px; border-radius:8px; font:inherit; font-size:18px; text-align:center; }
      #lock input { border:1.5px solid #d8dbe0; }
      #lock button { border:0; background:#d91717; color:#fff; cursor:pointer; }
    </style>
    <form>
      <h2>ኮድ ያስገቡ</h2>
      <input type="password" inputmode="numeric" autocomplete="off" required autofocus>
      <button>ግባ</button>
      <p role="alert"></p>
    </form>`;
  document.body.appendChild(box);

  let open = false;
  box.addEventListener('cancel', (e) => e.preventDefault());
  box.addEventListener('close', () => { if (!open) box.showModal(); });
  box.showModal();

  const form = box.querySelector('form');
  const input = box.querySelector('input');
  const button = box.querySelector('button');
  const message = box.querySelector('p');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    button.disabled = true;
    message.textContent = 'በማረጋገጥ ላይ…';
    try {
      const code = (await firebase.database().ref('banks-acc/access-code').once('value')).val();
      if (code !== null && input.value.trim() === String(code)) {
        open = true;
        log('correct code');
        try { localStorage.setItem(KEY, 'yes'); } catch (e) { /* will ask again next time */ }
        box.close();
        box.remove();
        resolve();
        return;
      }
      log('wrong code');
      message.textContent = 'የተሳሳተ ኮድ';
      input.value = '';
    } catch (err) {
      console.error(err);
      message.textContent = 'ኮዱን ማረጋገጥ አልተቻለም';
    }
    // short pause slows down guessing
    setTimeout(() => { button.disabled = false; input.focus(); }, 1500);
  });
});