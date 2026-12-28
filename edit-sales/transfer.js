// Stock Transfer: moves stock and records spending from one or more bank accounts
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

/* ===== BANK ROWS ===== */
function addBankRow() {
  const n = $('bankRows').children.length + 1;
  const row = document.createElement('div');
  row.innerHTML = `
    <label>ባንክ (${n}) (ገንዘብ ከወጣ)</label>
    <select class="bank"></select>
    <label>ሂሳብ (${n})</label>
    <select class="account"></select>
    <label>ከዚህ ሂሳብ የወጣ (ብር)</label>
    <input type="number" class="bank-amount" min="0.01" step="0.01">`;

  const bank = row.querySelector('.bank');
  const account = row.querySelector('.account');
  bank.append(new Option('ባንክ ይምረጡ', ''),
    ...Object.keys(banks).map((b) => new Option(b, b)));
  account.append(new Option('ሂሳብ ይምረጡ', ''));

  bank.onchange = () => {
    account.replaceChildren(new Option('ሂሳብ ይምረጡ', ''),
      ...Object.entries(banks[bank.value] || {}).map(([key, a]) =>
        new Option(`${a.name} - ${a.number}`, key)));
  };
  // choosing an account opens the next empty row
  account.onchange = () => {
    if (account.value && row === $('bankRows').lastElementChild) addBankRow();
  };

  $('bankRows').appendChild(row);
}

function readBanks() {
  return [...$('bankRows').children].flatMap((row, i) => {
    const bank = row.querySelector('.bank').value;
    const account = row.querySelector('.account').value;
    const amount = Number(row.querySelector('.bank-amount').value);
    if (!bank && !amount) return []; // empty row
    if (!bank || !account || !(amount > 0)) {
      throw new Error(`ባንክ (${i + 1}): ባንክ፣ ሂሳብ እና መጠን ያስገቡ።`);
    }
    return [{ bank, account, amount }];
  });
}

// no anonymous sign-in: send the person to the login page
firebase.auth().onAuthStateChanged(async (user) => {
  if (!user) return (window.location.href = '../loginpage.html');
  try {
    const all = (await db.ref('banks-acc').once('value')).val() || {};
    Object.entries(all).forEach(([bank, accounts]) => {
      if (typeof accounts === 'object') banks[bank] = accounts; // skips access-code
    });
    if (!$('bankRows').children.length) addBankRow();
  } catch (err) {
    alert('ባንኮችን መጫን አልተቻለም: ' + err.message);
  }
});

function ethiopianToday() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US-u-ca-ethiopic',
    { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'Africa/Addis_Ababa' })
    .formatToParts(new Date()).map((p) => [p.type, p.value]));
  return `${parts.day.padStart(2, '0')}/${parts.month.padStart(2, '0')}/${parts.year}`;
}

/* ===== TRANSFER ===== */
$('addBtn').addEventListener('click', async () => {
  const from = $('fromLocation').value;
  const to = $('toLocation').value;
  const amount = Number($('amount').value);
  let waga = $('waga').value.trim() === '' ? null : Number($('waga').value);
  const note = $('note').value.trim();

  if (!from || !to) return alert('❌ ከየት እና ወደ የት እንደሆነ ይምረጡ።');
  if (from === to) return alert('❌ መነሻ እና መድረሻ አንድ ሊሆኑ አይችሉም።');
  if (!Number.isInteger(amount) || amount <= 0) return alert('❌ ትክክለኛ ብዛት ያስገቡ።');
  if (waga !== null && !(waga >= 0)) return alert('❌ ትክክለኛ ዋጋ ያስገቡ።');

  let payments;
  try {
    payments = readBanks();
  } catch (err) {
    return alert('❌ ' + err.message);
  }
  // if ዋጋ is empty, use the total taken from the banks
  if (waga === null && payments.length) {
    waga = Math.round(payments.reduce((t, p) => t + p.amount, 0) * 100) / 100;
  }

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
    if (payments.length) record.banks = payments;

    // the transfer log and the spending are saved together, or not at all
    const updates = { [`stock_transfers/${db.ref('stock_transfers').push().key}`]: record };
    payments.forEach((p) => {
      updates[`bank-expenses/${p.bank}/${p.account}/${db.ref('bank-expenses').push().key}`] = {
        amount: p.amount,
        reason: `${product.name} x${amount}${note ? ' - ' + note : ''}`,
        date: ethiopianToday(),
        timestamp: Date.now(),
        by: firebase.auth().currentUser.email || ''
      };
    });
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