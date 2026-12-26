// Adds an account dropdown beside each "<BANK> Amount" title, using banks-acc/<BANK>/<acc>/{name, number}
(() => {
  const box = document.getElementById('bankInputs');

  // read once, after Firebase has restored the login
  const accounts = new Promise((resolve, reject) => {
    const stop = firebase.auth().onAuthStateChanged((user) => {
      if (!user) return;
      stop();
      firebase.database().ref('banks-acc').once('value')
        .then((snap) => resolve(snap.val() || {}), reject);
    });
  });

  async function addSelect(div) {
    const title = div.querySelector('h4');
    if (!title || div.querySelector('select')) return;

    const select = document.createElement('select');
    select.required = true; // the form won't submit until one is chosen
    select.add(new Option('Loading accounts…', ''));
    select.style.cssText = 'margin-left:10px;padding:6px 10px;border:1.5px solid #d8dbe0;border-radius:8px;font:inherit;max-width:100%';
    title.appendChild(select);

    try {
      const all = await accounts;
      // "cbe" on the page matches "CBE" in the database
      const key = Object.keys(all).find((k) => k.toLowerCase() === div.id.toLowerCase());
      const list = Object.values(all[key] || {});
      select.options[0].text = list.length ? 'Choose account' : 'No accounts found';
      list.forEach(({ name, number }) => {
        const option = new Option(`${name} - ${number}`, number);
        option.dataset.name = name;
        option.dataset.number = number;
        select.add(option);
      });
    } catch (err) {
      console.error(err);
      select.options[0].text = 'Could not load accounts';
    }
  }

  new MutationObserver(() => box.querySelectorAll(':scope > div').forEach(addSelect))
    .observe(box, { childList: true });
})();