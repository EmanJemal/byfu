// Shows the sales form in Amharic. Saved data and field names don't change.
(() => {
  const words = {
    'Information': 'መረጃ', 'Customer Name': 'የደንበኛ ስም', 'Full Payment': 'ሙሉ ክፍያ',
    'Qabd (Partial Payment)': 'ቀብድ (ከፊል ክፍያ)', 'Enter paid amount': 'የተከፈለውን መጠን ያስገቡ',
    'Total Ammount:': 'ጠቅላላ ድምር:', 'Expected Payment:': 'የሚጠበቅ ክፍያ:', 'Total Payment Paid:': 'የተከፈለ:', 'Birr': 'ብር',
    'Mobile bank': 'ሞባይል ባንክ', 'Mobile Bank': 'ሞባይል ባንክ', 'Note': 'ማስታወሻ', 'Today': 'ዛሬ', 'Select Date:': 'ቀን ይምረጡ:',
    'yyyy-mm-dd': 'ዓ.ም-ወር-ቀን', 'Cash': 'ጥሬ ገንዘብ', 'በ Cash ስንት ብር ገባ': 'በጥሬ ገንዘብ ስንት ብር ገባ',
    'ንግድ Bank': 'ንግድ ባንክ', 'Abysiniya Bank': 'አቢሲኒያ ባንክ', 'Awash Bank': 'አዋሽ ባንክ', 'Dashn Bank': 'ዳሽን ባንክ',
    'Oromia Bank': 'ኦሮሚያ ባንክ', 'Buna Bank': 'ቡና ባንክ', 'Abay Bank': 'ዓባይ ባንክ', 'ህብርት Bank': 'ህብረት ባንክ', 'ብርሃን Bank': 'ብርሃን ባንክ',
    'Payment Screenshot IDs': 'የክፍያ ስክሪንሾት መለያዎች', 'Screenshot ID': 'የስክሪንሾት መለያ',
    '➕ Add Screenshot ID': '➕ መለያ ጨምር', 'sifan_or_samhar': 'የሻጭ ስም', 'Submit': 'አስገባ',
    'Quantity': 'ብዛት', 'Amount In Birr': 'መጠን በብር', 'Price': 'ዋጋ', 'Date:': 'ቀን:'
  };
  const translate = (text) => {
    const t = text.trim();
    if (words[t]) return text.replace(t, words[t]);
    return text.replace(/^(\S+) Amount$/, '$1 መጠን').replace(/^Enter (\S+ )?amount$/, 'መጠን ያስገቡ');
  };
  function run() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.parentElement.closest('script, style')) continue;
      const next = translate(node.data);
      if (next !== node.data) node.data = next;
    }
    document.querySelectorAll('[placeholder]').forEach((el) => {
      const next = translate(el.placeholder);
      if (next !== el.placeholder) el.placeholder = next;
    });
  }
  run();
  new MutationObserver(run).observe(document.body, { childList: true, subtree: true, characterData: true });

  // pop-up messages
  const phrases = [
    ['Please fill in the following before submitting:', 'ከማስገባትዎ በፊት እነዚህን ይሙሉ:'],
    ['At least one product (go back and select products)', 'ቢያንስ አንድ ዕቃ (ተመልሰው ዕቃ ይምረጡ)'],
    ['Qabd (Partial Payment) amount', 'የቀብድ መጠን'],
    ['Cash amount or at least one Mobile Bank payment', 'የጥሬ ገንዘብ መጠን ወይም ቢያንስ አንድ የባንክ ክፍያ'],
    ['Amount for each checked Mobile Bank', 'ለተመረጠው እያንዳንዱ ባንክ መጠን'],
    ['Customer Name', 'የደንበኛ ስም'], ['sifan_or_samhar', 'የሻጭ ስም'], [' - Quantity', ' - ብዛት'], [' - Amount', ' - መጠን'],
    ['Purchase recorded!', 'ሽያጩ ተመዝግቧል!']
  ];
  const show = window.alert.bind(window);
  window.alert = (message) => show(phrases.reduce((m, [en, am]) => m.split(en).join(am), String(message)));
})();