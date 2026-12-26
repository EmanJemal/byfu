// Stock Transfer: moves stock and records ዋጋ as spending from a bank account
firebase.initializeApp({
  apiKey: "AIzaSyBSncXH9TG_q9VyJcn377j7YKESFC-KChI",
  authDomain: "byd-furniture-36585.firebaseapp.com",
  databaseURL: "https://byd-furniture-36585-default-rtdb.firebaseio.com",
  projectId: "byd-furniture-36585",
  appId: "1:133527815399:web:8ef671206d0478824ece42"
});
const db = firebase.database();
const $ = (id) => document.getElementById(id);
let banks = {};

const product = JSON.parse(localStorage.getItem('selectedProductFull'));
if (!product) {
  alert('No product selected. Please go back and select a product.');
  window.history.back();
} else {
  $('name').value = product.name || 'Unknown Product';
}

// no anonymous sign-in: send the person to the login page
firebase.auth().onAuthStateChanged(async (user) => {
  if (!user) return (window.location.href = '../loginpage.html');
  try {
    const all = (await db.ref('banks-acc').once('value')).val() || {};
    Object.entries(all).forEach(([bank, accounts]) => {
      if (typeof accounts !== 'object') return; // skips access-code
      banks[bank] = accounts;
      $('bank').add(new Option(bank, bank));
    });
  } catch (err) {
    alert('ባንኮችን መጫን አልተቻለም: ' + err.message);
  }
});

$('bank').addEventListener('change', () => {
  $('account').replaceChildren(new Option('ሂሳብ ይምረጡ', ''));
  Object.entries(banks[$('bank').value] || {}).forEach(([key, a]) =>
    $('account').add(new Option(`${a.name} - ${a.number}`, key)));
});

function ethiopianToday() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US-u-ca-ethiopic',
    { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'Africa/Addis_Ababa' })
    .formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${parts.day.padStart(2, '0')}/${parts.month.padStart(2, '0')}/${parts.year}`;
}

$('addBtn').addEventListener('click', async () => {
  const from = $('fromLocation').value;
  const to = $('toLocation').value;
  const amount = Number($('amount').value);
  const waga = $('waga').value.trim() === '' ? null : Number($('waga').value);
  const note = $('note').value.trim();
  const bank = $('bank').value;
  const account = $('account').value;

  if (!from || !to) return alert('❌ ከየት እና ወደ የት እንደሆነ ይምረጡ።');
  if (from === to) return alert('❌ መነሻ እና መድረሻ አንድ ሊሆኑ አይችሉም።');
  if (!Number.isInteger(amount) || amount <= 0) return alert('❌ ትክክለኛ ብዛት ያስገቡ።');
  if (waga !== null && !(waga >= 0)) return alert('❌ ትክክለኛ ዋጋ ያስገቡ።');
  if (bank && !account) return alert('❌ ሂሳብ ይምረጡ።');
  if (bank && !(waga > 0)) return alert('❌ ከሂሳቡ የወጣውን ዋጋ ያስገቡ።');

  const btn = $('addBtn');
  btn.disabled = true;
  btn.textContent = 'Processing...';

  const productRef = db.ref('products/' + product.key);
  const count = (p, place) => parseInt(p[`amount_${place}`]) || 0;
  // "outsider" has no stock field, so it is skipped
  const move = (p, n) => {
    if (from !== 'outsider') p[`amount_${from}`] = count(p, from) - n;
    p[`amount_${to}`] = count(p, to) + n;
    return p;
  };
  let before = null;

  try {
    const result = await productRef.transaction((p) => {
      if (p === null) return p; // not loaded yet, Firebase will retry
      if (from !== 'outsider' && count(p, from) < amount) return; // cancel
      before = { from: count(p, from), to: count(p, to) };
      return move(p, amount);
    });
    if (!result.committed || !result.snapshot.val()) {
      alert('❌ በቂ ዕቃ የለም። ዝውውሩ አልተደረገም።');
      return;
    }         

    const record = {
      type: 'transfer', product_code: product.code, product_name: product.name,
      from, to, amount, waga, note, before_to: before.to, after_to: before.to + amount,
      timestamp: Date.now(), date_added: new Date().toISOString()
    };
    if (from !== 'outsider') Object.assign(record, { before_from: before.from, after_from: before.from - amount });
    if (bank) Object.assign(record, { bank, account });

    // the transfer log and the spending are saved together, or not at all
    const updates = { [`stock_transfers/${db.ref('stock_transfers').push().key}`]: record };
    if (bank) {
      updates[`bank-expenses/${bank}/${account}/${db.ref('bank-expenses').push().key}`] = {
        amount: waga,
        reason: `${product.name} x${amount}${note ? ' - ' + note : ''}`,
        date: ethiopianToday(),
        timestamp: Date.now(),
        by: firebase.auth().currentUser.email || ''
      };
    }
    try {
      await db.ref().update(updates);
    } catch (err) {
      await productRef.transaction((p) => p && move(p, -amount)); // put the stock back
      throw err;
    }

    alert('✅ ዝውውሩ ተሳክቷል!');
    window.history.back();
  } catch (err) {
    console.error(err);
    alert('❌ ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Complete Transfer';
  }
});