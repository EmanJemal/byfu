// Dube (credit) bank. Load AFTER the page's main <script>.
(() => {
  const isDube = (a) => a.bank.toLowerCase() === 'dube';
  const baseBuild = build, baseRender = render;

  document.head.insertAdjacentHTML('beforeend', `<style>
    #list h2.creditTitle { color:#8a5300; border-top:2px dashed #c98200; padding-top:16px; }
    #list .account.credit { background:#fff6df; border:2px dashed #c98200; color:#5c3700; }
    #list .account.credit.active { background:#ffe9b3; border-style:solid; }
    #details.credit { background:#fffaec; border:2px dashed #c98200; }
    tr.dubePaid td { background:#d4f4dd; }
    #dubeOpen, #dubeForm button.save { background:#157a3b; color:#fff; border:0; cursor:pointer; font-weight:600; }
    #dubeModal { position:fixed; inset:0; margin:auto; height:fit-content; max-height:90vh; overflow:auto; width:min(95vw,460px); border:0; border-top:8px solid #157a3b; border-radius:14px; padding:24px; }
    #dubeModal::backdrop { background:rgba(0,0,0,.5); }
    #dubeForm { flex-direction:column; }
    #dubeForm label { display:flex; flex-direction:column; gap:4px; font-weight:600; font-size:14px; }
    #dubeForm input, #dubeForm select { flex:none; width:100%; }
  </style>`);

  document.body.insertAdjacentHTML('beforeend', `<dialog id="dubeModal">
    <h2>ዱቤ ተከፈለ</h2><p id="dubeInto"></p>
    <form id="dubeForm">
      <label>የዱቤ ሂሳብ<select name="credit" required></select></label>
      <label>የተከፈለ መጠን (ብር)<input name="amount" type="number" min="0.01" step="0.01" required></label>
      <label>ማስታወሻ<input name="note"></label>
      <button class="save">ክፍያውን አስቀምጥ</button>
      <button type="button" id="dubeClose">ዝጋ</button>
    </form>
  </dialog>`);
  $('heading').insertAdjacentHTML('afterend', '<button type="button" id="dubeOpen">ዱቤ ተከፈለ</button>');

  // Dube is what the shop OWES: its expenses are credit purchases, payments come out of a real bank
  build = function (all = false) {
    const list = baseBuild(all);
    const everything = all ? list : baseBuild(true); // debt ignores the date filter
    const paid = everything.flatMap((a) => a.expenses.filter((e) => e.dubeFrom));
    list.filter(isDube).forEach((a) => {
      const full = everything.find((x) => x.id === a.id);
      a.payments = paid.filter((p) => p.dubeFrom === a.id);
      a.bought = a.capital + sum(full.expenses);
      a.left = a.bought - sum(a.payments); // still owed
    });
    return list;
  };

  const newest = (rows) => [...rows].sort((x, y) => y.key - x.key);
  function paintExpenses(rows) {
    table('expenses', ['ቀን', 'ለምን ወጣ', 'መጠን'], rows.map((e) => [day(e.key), e.reason, birr(e.amount)]));
    rows.forEach((e, i) => { if (e.dubeFrom) $('expenses').rows[i + 1].className = 'dubePaid'; });
  }

  render = function () {
    baseRender();
    const list = build();
    const cash = list.filter((a) => !isDube(a));

    $('totals').replaceChildren();
    [['ከሽያጭ የገባ', sum(cash.flatMap((a) => a.sales))],
     ['ወጪ', sum(cash.flatMap((a) => a.expenses))],
     ['ቀሪ', cash.reduce((t, a) => t + a.left, 0)],
     ['ያልተከፈለ ዱቤ', list.filter(isDube).reduce((t, a) => t + a.left, 0)]]
      .forEach(([label, value]) => el('b', birr(value), el('div', label, $('totals'))));

    const buttons = $('list').querySelectorAll('.account');
    const creditNodes = [];
    list.filter((a) => a.acc || a.sales.length).forEach((a, i) => {
      const button = buttons[i], figures = button.querySelector('.figures');
      if (isDube(a)) {
        button.classList.add('credit');
        figures.replaceChildren();
        el('span', 'በዱቤ የተገዛ: ' + birr(a.bought), figures);
        el('span', 'የተከፈለ: ' + birr(sum(a.payments)), figures);
        el('span', 'ቀሪ ዱቤ: ' + birr(a.left), figures);
        creditNodes.push(button);
      }
    });
    const title = [...$('list').querySelectorAll('h2')].find((h) => h.textContent === 'DUBE');
    if (title) {
      title.textContent = 'ዱቤ (Credit)';
      title.className = 'creditTitle';
      $('list').append(title, ...creditNodes); // credit goes last
    }

    const a = list.find((x) => x.id === selected);
    if (!a) return;
    const credit = isDube(a);
    $('details').classList.toggle('credit', credit);
    $('dubeOpen').hidden = credit || !a.acc;
    $('transfers').parentElement.hidden = $('transfers').parentElement.previousElementSibling.hidden = credit;
    $('spend').hidden = !a.acc;
    $('spend').querySelector('h2').textContent = credit ? 'የዱቤ ግዢዎች እና ክፍያዎች' : 'ግዢ እና ወጪዎች';
    $('sales').parentElement.hidden = $('sales').parentElement.previousElementSibling.hidden = credit && !a.sales.length;
    if (credit) $('heading').textContent = `${a.name}። ቀሪ ዱቤ ${birr(a.left)}`;
    paintExpenses(newest(credit ? [...a.expenses, ...a.payments] : a.expenses));
  };
  $('since').oninput = render;

  // no transfers to or from the credit bank
  const startTransfer = $('transferStart').onclick;
  $('transferStart').onclick = () => {
    startTransfer();
    ['fromBank', 'toBank'].forEach((n) => [...tf[n].options].forEach((o) => { if (o.value.toLowerCase() === 'dube') o.remove(); }));
  };

  const form = $('dubeForm');
  $('dubeOpen').onclick = () => {
    const all = build(true);
    const credits = all.filter((a) => isDube(a) && a.left > 0);
    if (!credits.length) return alert('ያልተከፈለ ዱቤ የለም።');
    const into = all.find((a) => a.id === selected);
    form.reset();
    fill(form.credit, credits.map((a) => [a.id, `${a.name} ${a.number} (ቀሪ ${birr(a.left)})`]));
    $('dubeInto').textContent = `የሚከፈልበት: ${into.bank.toUpperCase()}: ${into.name}`;
    $('dubeModal').showModal();
  };
  $('dubeClose').onclick = () => $('dubeModal').close();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const all = build(true);
    const into = all.find((a) => a.id === selected);
    const credit = all.find((a) => a.id === form.credit.value);
    const amount = Number(form.amount.value);
    if (!into?.acc || !credit) return;
    if (amount > credit.left) return alert('መጠኑ ከቀሪው ዱቤ ይበልጣል።');
    const button = form.querySelector('.save');
    button.disabled = true;
    const note = form.note.value.trim();
    try {
      await db.ref(`bank-expenses/${into.bank}/${into.acc}`).push({
        amount, note,
        dubeFrom: credit.id,
        reason: `ዱቤ ተከፈለ: ${credit.name}${note ? ' (' + note + ')' : ''}`,
        date: day(toEthiopian(Date.now())),
        timestamp: Date.now(),
        by: firebase.auth().currentUser.email || ''
      });
      $('dubeModal').close();
    } catch (err) { alert(err.message); }
    button.disabled = false;
  };
})();