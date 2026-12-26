// Stock warnings and safe stock updates
const STOCK_FIELDS = {
  store: 'amount_store',
  suq: 'amount_suq',
  phoenix_suq: 'amount_phoenix_suq',
  store_72: 'amount_store_72',
  store_49: 'amount_store_49',
  bulbula: 'amount_bulubula',
  bulubula: 'amount_bulubula',
  store_extra: 'amount_store_extra'
};

const stockRef = (p) =>
  firebase.database().ref(`products/${p.id}/${STOCK_FIELDS[p.choice] || 'amount_store'}`);

let reserved = [];

// Puts reserved stock back (used when a sale is not saved)
async function releaseStock() {
  for (const { ref, qty } of reserved.splice(0)) {
    await ref.transaction((current) => (parseInt(current) || 0) + qty);
  }
}

// Before saving: takes the stock. Returns false, and takes nothing, if any item is short.
async function confirmStock(products) {
  try {
    for (const p of products) {
      const qty = Number(p.qty);
      const name = `${p.name} (${p.choice})`;
      if (!Number.isInteger(qty) || qty <= 0) {
        await releaseStock();
        alert(`${name}: enter a whole quantity of 1 or more.`);
        return false;
      }
      const ref = stockRef(p);
      const result = await ref.transaction((current) => {
        if (current === null) return current; // not loaded yet, Firebase will retry
        const left = parseInt(current) || 0;
        return left >= qty ? left - qty : undefined; // undefined cancels
      });
      const left = parseInt(result.snapshot.val()) || 0;
      if (!result.committed || result.snapshot.val() === null) {
        await releaseStock();
        alert(`❌ በቂ stock የለም. ስለዛ አልተዘገብ.\n\n${name}: ለመሸጥ የታሰበ ${qty}, ያለው stock ላይ ${left} .`);
        return false;
      }
      reserved.push({ ref, qty });
    }
    return true;
  } catch (err) {
    await releaseStock();
    throw err;
  }
}

// After the sale is saved: the stock is already taken
async function deductStock() {
  reserved = [];
}