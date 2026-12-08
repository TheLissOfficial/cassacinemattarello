let products = [];
let cart = [];
let discountIndex = null;
let currentUser = null;
const API_BASE = location.hostname === "thelissofficial.github.io" ? "https://cassacinemattarello.onrender.com" : "";
const $ = id => document.getElementById(id);
let authToken = localStorage.getItem("cinematta_token") || "";
let simulationMode = false;
const money = n => new Intl.NumberFormat("it-IT", { style:"currency", currency:"EUR" }).format(Number(n || 0));
const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
// Il motivo dell'annullamento è obbligatorio (almeno 3 caratteri).
function askVoidReason() {
  const reason = (prompt("Motivo dell'annullamento (obbligatorio):") || "").trim();
  if (!reason) { alert("Annullamento non eseguito: il motivo è obbligatorio."); return ""; }
  if (reason.length < 3) { alert("Annullamento non eseguito: il motivo è troppo corto (minimo 3 caratteri)."); return ""; }
  return reason;
}
const roleLabel = role => ({ operatore:"Cassiere", admin:"Amministratore", resocontista:"Resocontista", magazziniere:"Magazziniere" }[role] || role);
async function api(url, options={}) {
  if (simulationMode) { if(url === "/api/sales/current") url="/api/sim/current"; else if(url === "/api/cash/open") url="/api/sim/open"; else if(url === "/api/sales") url="/api/sim/sales"; else if(url.startsWith("/api/cash/close/")) url="/api/sim/close"; }
  const response = await fetch(API_BASE + url, { ...options, credentials:"omit", headers:{ "Content-Type":"application/json", ...(authToken ? { Authorization:"Bearer " + authToken } : {}), ...(options.headers||{}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Errore nella richiesta.");
  return data;
}
// Gli avvisi di errore della cassa compaiono in un pop-up rosso a tutto schermo, da chiudere con OK.
// showError("") non fa nulla: serve solo dove prima ripuliva la riga di errore.
function showError(message) {
  if (!message) return;
  $("alertMessage").textContent = message;
  $("alertOverlay").classList.remove("hidden");
  $("alertOk").focus();
}
// Su telefono/tablet il focus automatico aprirebbe la tastiera: lo si fa solo su computer
function focusBarcode() { if (window.matchMedia("(pointer: coarse)").matches || window.innerWidth <= 1000) return; $("barcodeScanInput").focus(); }
function closeAlert() { $("alertOverlay").classList.add("hidden"); if (!$("posContainer").classList.contains("hidden")) focusBarcode(); }
$("alertOk").onclick = closeAlert;
document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("alertOverlay").classList.contains("hidden")) closeAlert(); });
function totalCart() { return cart.reduce((sum, item) => sum + item.price * item.quantity * (1-item.discount/100), 0); }

async function start() {
  try {
    const me = await api("/api/me");
    currentUser = me.user;
    await api("/api/app-open", { method:"POST", body:"{}" });
    $("loginOverlay").classList.add("hidden");
    const warehouseOnly = currentUser.role === "magazziniere";
    document.body.classList.toggle("warehouse-view", warehouseOnly);
    if (warehouseOnly) {
      // Il Magazziniere vede solo la gestione del magazzino: niente cassa, resoconti o account.
      $("posContainer").classList.add("hidden");
      $("adminModal").classList.remove("hidden");
      $("adminTitle").textContent = "Magazzino";
      $("logoutWarehouse").classList.remove("hidden");
      $("adminCurrentAccount").textContent = `Account collegato: ${currentUser.username} · ${roleLabel(currentUser.role)}`;
      await refreshAdmin();
      return;
    }
    $("posContainer").classList.remove("hidden");
    $("currentUser").textContent = `👤 ${currentUser.username} (${roleLabel(currentUser.role)})`;
    const reportOnly = currentUser.role === "resocontista";
    $("adminRankingExportActions").classList.toggle("hidden", currentUser.role !== "admin");
    $("reportRankingExportActions").classList.toggle("hidden", currentUser.role !== "resocontista");
    simulationMode=false;
    $("simulationToggle").classList.toggle("hidden",currentUser.role!=="admin");
    $("simulationToggleClosed").classList.toggle("hidden",currentUser.role!=="admin");
    document.body.classList.toggle("report-view", reportOnly);
    $("showReports").classList.toggle("hidden", !["admin","resocontista"].includes(currentUser.role));
    $("showRanking").classList.toggle("hidden", !["admin","resocontista"].includes(currentUser.role));
    $("showReportsClosed").classList.toggle("hidden", !["admin","resocontista"].includes(currentUser.role));
    $("reportExpiredProduct").classList.toggle("hidden", !["admin","operatore"].includes(currentUser.role));
    if (reportOnly) {
      $("reportsPanel").classList.remove("hidden");
      $("warehousePanel").classList.remove("hidden");
      await Promise.all([loadReports(), loadWarehouseReadOnly()]);
      return;
    }
    $("closeCash").classList.remove("hidden");
    if (currentUser.role === "admin") {
      $("openAdmin").classList.remove("hidden");
      $("openAdminClosed").classList.remove("hidden");
    }
    products = (await api("/api/products")).products;
    renderProducts();
    await refreshCash();
    focusBarcode();
  } catch (_) {
    $("loginOverlay").classList.remove("hidden");
    $("posContainer").classList.add("hidden");
    $("adminModal").classList.add("hidden");
    document.body.classList.remove("warehouse-view");
  }
}
$("loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  $("loginError").textContent = "";
  try {
    const login = await api("/api/login", { method:"POST", body:JSON.stringify({ username:$("loginUser").value, password:$("loginPass").value }) });
    authToken = login.token;
    localStorage.setItem("cinematta_token", authToken);
    $("loginPass").value = "";
    await start();
  } catch (err) { $("loginError").textContent = err.message; }
});
async function logoutNow() { try { await api("/api/logout", { method:"POST", body:"{}" }); } finally { authToken = ""; localStorage.removeItem("cinematta_token"); location.reload(); } }
$("logout").onclick = logoutNow;
$("logoutClosed").onclick = logoutNow;
$("logoutWarehouse").onclick = logoutNow;

function renderProducts() {
  const grid = $("productGrid");
  grid.innerHTML = "";
  // Prenotazione: tessera fissa, sempre la prima. Chiede il numero di persone (0,50 € ogni 5).
  const booking = document.createElement("button");
  booking.className = "product-btn booking-btn";
  booking.innerHTML = `<span class="product-name">Prenotazione</span><span class="product-price">${money(0.5)}</span><span class="product-category">PERSONE</span>`;
  booking.addEventListener("click", () => openBooking());
  grid.appendChild(booking);
  products.forEach(product => {
    // Prodotto a 0 scorte: non si può vendere. (In simulazione le scorte non contano: non vengono toccate.)
    const soldOut = !simulationMode && Number.isFinite(product.stock) && product.stock <= 0;
    const low = !simulationMode && !soldOut && Number.isFinite(product.stock) && product.stock <= 10;
    const button = document.createElement("button");
    button.className = "product-btn" + (soldOut ? " sold-out" : "");
    button.disabled = soldOut;
    button.innerHTML = `<span class="product-name">${esc(product.name)}</span><span class="product-price">${money(product.price)}</span><span class="product-category">${esc(product.category)}</span>${soldOut ? `<span class="product-stock out">ESAURITO</span>` : low ? `<span class="product-stock low">Disponibili: ${product.stock}</span>` : ""}`;
    button.addEventListener("click", () => { addProduct(product); focusBarcode(); });
    grid.appendChild(button);
  });
}
// Quanti pezzi di questo prodotto si possono ancora aggiungere al carrello (nessun limite in simulazione).
function stockLeft(product) {
  if (simulationMode || !Number.isFinite(product.stock)) return Infinity;
  return product.stock - cart.filter(x => x.code === product.code).reduce((s, x) => s + x.quantity, 0);
}
function bookingPrice(n) { return Math.ceil(n / 5) * 0.5; }
function openBooking() {
  $("bookingPeople").value = 1; updateBookingPrice();
  $("bookingModal").classList.remove("hidden");
  setTimeout(() => { $("bookingPeople").focus(); $("bookingPeople").select(); }, 50);
}
function updateBookingPrice() {
  const n = Number($("bookingPeople").value);
  const ok = Number.isInteger(n) && n >= 1 && n <= 148;
  $("bookingPrice").textContent = ok ? money(bookingPrice(n)) : "—";
}
$("bookingPeople").addEventListener("input", updateBookingPrice);
$("bookingPeople").addEventListener("keydown", e => { if (e.key === "Enter") $("confirmBooking").click(); });
$("cancelBooking").onclick = () => $("bookingModal").classList.add("hidden");
$("confirmBooking").onclick = () => {
  const n = Number($("bookingPeople").value);
  if (!Number.isInteger(n) || n < 1 || n > 148) return alert("Inserisci un numero di persone valido (da 1 a 148).");
  cart.push({ booking:true, people:n, name:`Prenotazione (${n} ${n === 1 ? "persona" : "persone"})`, price:bookingPrice(n), quantity:1, discount:0 });
  $("bookingModal").classList.add("hidden");
  renderCart(cart.length - 1);
};
function addProduct(product) {
  if (stockLeft(product) < 1) {
    return showError(product.stock <= 0 ? `${product.name}: esaurito.` : `${product.name}: disponibili solo ${product.stock}.`);
  }
  const found = cart.find(x => x.code === product.code && x.discount === 0);
  if (found) found.quantity++;
  else cart.push({ code:product.code, name:product.name, price:Number(product.price), quantity:1, discount:0 });
  renderCart(found ? cart.indexOf(found) : cart.length - 1);
}
let barcodeIdleTimer = null;
let lastBarcodeKeyAt = 0;
function processBarcode() {
  const input = $("barcodeScanInput");
  const code = input.value.trim();
  input.value = "";
  if (!code) { input.focus(); return; }
  const product = products.find(p => String(p.code).trim().toLowerCase() === code.toLowerCase());
  if (product) {
    addProduct(product);
    showError("");
  } else {
    showError(`Codice "${code}" non trovato nel catalogo.`);
  }
  input.focus();
}
// L'Invio non deve mai pagare o aggiungere nulla da solo: nella cassa serve solo alla pistola barcode.
// (Un pulsante appena cliccato mantiene il focus e l'Invio lo ripremerebbe.)
document.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.target.id === "barcodeScanInput") return;
  if (e.target.closest && e.target.closest("#posContainer") && e.target.matches("input, button, select")) e.preventDefault();
}, true);
// Dopo il clic su un pulsante della cassa il focus torna libero, così l'Invio non lo riattiva.
$("posContainer").addEventListener("click", e => {
  const b = e.target.closest("button");
  if (b && b.id !== "barcodeScanInput") setTimeout(() => b.blur(), 0);
});
$("barcodeScanInput").addEventListener("keydown", e => {
  const input = $("barcodeScanInput");
  if (e.key === "Enter" || e.key === "Tab") {
    e.preventDefault();
    clearTimeout(barcodeIdleTimer);
    processBarcode();
    return;
  }
  if (e.key.length !== 1) return;
  const now = Date.now();
  // La pausa tra i caratteri segnala la fine della scansione, senza tasti aggiuntivi.
  if (input.value && now - lastBarcodeKeyAt > 120) {
    clearTimeout(barcodeIdleTimer);
    processBarcode();
  }
  lastBarcodeKeyAt = now;
  clearTimeout(barcodeIdleTimer);
  barcodeIdleTimer = setTimeout(() => {
    if (document.activeElement === input && input.value.trim()) processBarcode();
  }, 180);
});
$("addTicket").onclick = () => {
  const price = Number($("ticketPriceInput").value);
  if (!Number.isFinite(price) || price <= 0) return showError("Inserisci un prezzo biglietto valido.");
  cart.push({ ticket:true, name:"Biglietto Cinema", price, quantity:1, discount:0 });
  $("ticketPriceInput").value = "";
  renderCart(cart.length - 1);
};
// Porta in vista nel carrello l'ultimo prodotto aggiunto/selezionato (scorre solo il carrello, non la pagina)
function scrollCartTo(index) {
  const wrap = document.querySelector(".cart-table-wrapper"), row = $("cartTableBody").rows[index];
  if (!wrap || !row) return;
  const head = wrap.querySelector("thead") ? wrap.querySelector("thead").offsetHeight : 0;
  const top = row.offsetTop, bottom = top + row.offsetHeight;
  if (top - head < wrap.scrollTop) wrap.scrollTop = Math.max(0, top - head);
  else if (bottom > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = bottom - wrap.clientHeight + 4;
}
function renderCart(focusIndex) {
  $("cartTableBody").innerHTML = cart.map((item,i) => `
    <tr>
      <td>${esc(item.name)}${item.discount ? `<br><small>(-${item.discount}%)</small>` : ""}</td>
      <td><span class="qty-ctl"><button data-action="minus" data-i="${i}" aria-label="Diminuisci">−</button><b>${item.quantity}</b><button data-action="plus" data-i="${i}" aria-label="Aumenta">+</button></span></td>
      <td>${money(item.price*item.quantity*(1-item.discount/100))}</td>
      <td><span class="qty-ctl"><button data-action="discount" data-i="${i}" aria-label="Sconto">%</button><button data-action="remove" data-i="${i}" aria-label="Rimuovi">X</button></span></td>
    </tr>`).join("");
  $("totalDisplay").textContent = money(totalCart());
  if ($("cartBarTotal")) { $("cartBarTotal").textContent = money(totalCart()); $("cartBarCount").textContent = cart.reduce((n, i) => n + (Number(i.qty ?? i.quantity) || 0), 0); }
  showError("");
  if (Number.isInteger(focusIndex)) scrollCartTo(focusIndex);
}
$("cartTableBody").addEventListener("click", e => {
  const b = e.target.closest("button[data-action]");
  if (!b) return;
  const i = Number(b.dataset.i), action = b.dataset.action;
  if (action === "plus") {
    const p = products.find(x => x.code === cart[i].code);
    if (p && stockLeft(p) < 1) return showError(`${p.name}: disponibili solo ${p.stock}.`);
    cart[i].quantity++;
  }
  if (action === "minus") { cart[i].quantity--; if (cart[i].quantity <= 0) cart.splice(i,1); }
  if (action === "remove") cart.splice(i,1);
  if (action === "discount") {
    discountIndex = i;
    $("discountInputVal").value = cart[i].discount || 10;
    $("discountQuantityInput").value = cart[i].quantity;
    $("discountQuantityInput").max = cart[i].quantity;
    $("discountReasonInput").value = cart[i].discountReason || "";
    $("discountModal").classList.remove("hidden"); return;
  }
  renderCart();
});
$("confirmDiscount").onclick = () => {
  const val = Number($("discountInputVal").value);
  const discountedQuantity = Number($("discountQuantityInput").value);
  const reason = $("discountReasonInput").value.trim();
  if (discountIndex === null || !Number.isFinite(val) || val < 0 || val > 100) return alert("Sconto non valido.");
  const original = cart[discountIndex];
  if (!Number.isInteger(discountedQuantity) || discountedQuantity < 0 || discountedQuantity > original.quantity) {
    return alert("La quantità da scontare deve essere un numero intero compreso tra 0 e " + original.quantity + ".");
  }
  if (val > 0 && discountedQuantity > 0 && !reason) return alert("Inserisci la motivazione dello sconto.");

  if (val === 0) {
    original.discount = 0;
    original.discountReason = "";
  } else if (discountedQuantity > 0) {
    const discountedRow = { ...original, quantity:discountedQuantity, discount:val, discountReason:reason };
    original.quantity -= discountedQuantity;
    if (original.quantity === 0) cart.splice(discountIndex, 1);
    cart.splice(discountIndex + (original.quantity > 0 ? 1 : 0), 0, discountedRow);
  }
  discountIndex = null; $("discountModal").classList.add("hidden"); renderCart();
};
$("cancelDiscount").onclick = () => $("discountModal").classList.add("hidden");
async function pay(method) {
  if (!cart.length) return showError("Il carrello è vuoto.");
  const cashReceived = Number($("cashInput").value);
  try {
    const items = cart.map(item => ({
      code:item.code || null, ticket:Boolean(item.ticket), price:item.ticket ? item.price : undefined,
      booking:Boolean(item.booking), people:item.booking ? item.people : undefined,
      quantity:item.quantity, discount:item.discount, discountReason:item.discountReason || ""
    }));
    const result = await api("/api/sales", { method:"POST", body:JSON.stringify({ paymentMethod:method, items, cashReceived }) });
    cart = []; $("cashInput").value = ""; renderCart(); await refreshCash();
    if (!simulationMode) refreshPosProducts().catch(() => {}); // aggiorna le scorte mostrate in cassa
    if (method === "Staff") alert("Omaggio Staff registrato.");
    else if (method === "Contanti") {
      $("modalChangeAmount").textContent = money(result.change);
      $("changeModal").classList.remove("hidden");
    } else alert(`Pagamento POS di ${money(result.total)} registrato.`);
  } catch (err) {
    showError(err.message);
    if (!simulationMode) refreshPosProducts().catch(() => {}); // es. scorte esaurite nel frattempo: mostra i numeri aggiornati
  }
}
$("payCash").onclick = () => pay("Contanti");
$("payPos").onclick = () => pay("POS");
$("payNoi").onclick = () => {
  if (cart.some(i => i.ticket || i.booking)) return showError("Staff vale solo per i prodotti, non per biglietti e prenotazioni.");
  if (!confirm("Registrare questi prodotti come omaggio Staff (gratis, scalati dal magazzino)?")) return;
  pay("Staff");
};
$("closeChange").onclick = () => $("changeModal").classList.add("hidden");

async function refreshCash() {
  const data = await api("/api/sales/current");
  const isOpen = Boolean(data.cashSession);
  document.body.classList.toggle("cash-closed", !isOpen);
  $("cashOpenScreen").classList.toggle("hidden", isOpen);
  $("closeCash").classList.toggle("hidden", !isOpen);
  if (!isOpen) {
    $("fundStatus").textContent = "Nessuna cassa aperta";
    $("sessionTotal").textContent = `Incasso cassa: ${money(0)}`;
    $("salesStatsList").textContent = "Apri una cassa per iniziare.";
    return;
  }
  $("fundStatus").textContent = `Fondo cassa iniziale: ${money(data.cashSession.opening_fund)}`;
  $("sessionTotal").textContent = `Incasso cassa: ${money(data.totals.revenue)}`;
  if (data.noi) $("noiInfo").textContent = `Omaggi Staff usati in questa cassa: ${data.noi.used} su ${data.noi.limit}`;
  $("salesStatsList").innerHTML = data.items.length ? data.items.map(x => `<div>• ${x.quantity} di ${esc(x.name)}</div>`).join("") : "Nessuna vendita effettuata.";
  focusBarcode();
}
async function loadReports() {
  const panel = $("reportsPanel");
  panel.textContent = "Caricamento resoconti...";
  try {
    const data = await api("/api/reports");
    panel.innerHTML = data.cashSessions.length ? data.cashSessions.map(c =>
      `<div class="report-row"><span><b>Cassa #${c.daily_number} - ${new Date(c.opened_at).toLocaleDateString("it-IT")}</b> · ${c.closed_at ? "Chiusa" : "Aperta"} · Aperta da: ${esc(c.opened_by_name || "Non registrato")} · Chiusa da: ${esc(c.closed_by_name || "—")} · Apertura: ${new Date(c.opened_at).toLocaleString("it-IT")} · ${money(c.revenue)} · ${c.transactions} vendite</span><span><button class="btn-action" data-sales="${c.id}">Transazioni</button> <button class="btn-action" data-pdf-id="${c.id}">Scarica PDF</button> ${["admin","resocontista"].includes(currentUser.role) ? `<button class="btn-action" data-report-id="${c.id}">Scarica CSV</button>` : ""} ${currentUser.role === "admin" && c.closed_at ? `<button class="btn-danger" data-delete-report="${c.id}">Elimina</button>` : ""}</span></div><div id="sales-${c.id}" class="sale-list hidden"></div>`
    ).join("") : "Nessun resoconto disponibile.";
  } catch (err) { panel.textContent = err.message; }
}
$("showReports").onclick = async () => { const p=$("reportsPanel"); p.classList.toggle("hidden"); if(!p.classList.contains("hidden")) await loadReports(); };
$("reportsPanel").addEventListener("click", async e => {
  const show=e.target.closest("button[data-sales]");
  const paymentSave=e.target.closest("button[data-save-payment]");
  if(paymentSave){const select=paymentSave.closest(".sale-row").querySelector("[data-payment-method]");try{await api(`/api/admin/sales/${paymentSave.dataset.savePayment}/payment-method`,{method:"PATCH",body:JSON.stringify({paymentMethod:select.value})});alert("Modalità di pagamento aggiornata.");await loadReports();}catch(err){alert(err.message);}return;}
  const cancel=e.target.closest("button[data-void-sale]");
  const download=e.target.closest("button[data-report-id]");
  const pdf=e.target.closest("button[data-pdf-id]");
  const deleteReport=e.target.closest("button[data-delete-report]");
  if(show) {
    const id=show.dataset.sales, box=$("sales-"+id); box.classList.toggle("hidden"); if(box.classList.contains("hidden")) return;
    try { const d=await api("/api/reports/"+id+"/sales"); box.innerHTML=d.sales.length ? d.sales.map(x=>`<div class="sale-row${x.voided_at ? ' sale-voided' : ''}"><span><b>${new Date(x.created_at).toLocaleString("it-IT")} · Vendita #${x.id}</b> · ${esc(x.username)} · <span class="pay-badge pay-${esc(x.payment_method)}">${esc(x.payment_method)}</span> · ${money(x.total)}${x.voided_at ? ' <span class="void-badge">ANNULLATA</span>' : ""}<br><small>${esc(x.items||"")}</small></span>${x.voided_at || x.payment_method === "Staff" || currentUser.role === "resocontista" ? "" : `<span class="sale-actions">${currentUser.role==="admin" && x.payment_method!=="Staff" ? `<select data-payment-method="${x.id}" aria-label="Modalità pagamento"><option value="Contanti" ${x.payment_method==="Contanti"?"selected":""}>Contanti</option><option value="POS" ${x.payment_method==="POS"?"selected":""}>POS</option></select><button class="btn-action" data-save-payment="${x.id}">Salva pagamento</button>` : ""}<button class="btn-danger" data-void-sale="${x.id}">Annulla</button></span>`}</div>`).join("") : "Nessuna vendita."; } catch(err) { box.textContent=err.message; }
    return;
  }
  if(cancel) { if(!confirm("Annullare questa vendita? Sarà esclusa da incassi e classifica.")) return; const reason=askVoidReason(); if(!reason) return; try { await api("/api/sales/"+cancel.dataset.voidSale+"/void",{method:"POST",body:JSON.stringify({reason})}); await loadReports(); await refreshCash(); } catch(err) { alert(err.message); } return; }
  if(deleteReport) {
    const id=deleteReport.dataset.deleteReport;
    if(!confirm("Eliminare definitivamente il resoconto della cassa #"+id+" e tutte le sue vendite? L'operazione non si può annullare.")) return;
    try { await api("/api/admin/reports/"+id,{method:"DELETE"}); await loadReports(); await refreshAdmin(); }
    catch(err) { alert(err.message); }
    return;
  }
  if(pdf) {
    try { const response=await fetch(API_BASE+"/api/reports/"+pdf.dataset.pdfId+".pdf",{headers:authToken?{Authorization:"Bearer "+authToken}:{}}); if(!response.ok) throw new Error("Download PDF non riuscito."); const blob=await response.blob(); const url=URL.createObjectURL(blob); const link=document.createElement("a"); link.href=url; link.download="resoconto-cassa-"+pdf.dataset.pdfId+".pdf"; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url); }
    catch(err) { alert(err.message); }
    return;
  }
  if(download) {
    try { const response=await fetch(API_BASE+"/api/reports/"+download.dataset.reportId+".csv",{headers:authToken?{Authorization:"Bearer "+authToken}:{}}); if(!response.ok) throw new Error("Download non riuscito."); const blob=await response.blob(); const url=URL.createObjectURL(blob); const link=document.createElement("a"); link.href=url; link.download="resoconto-cassa-"+download.dataset.reportId+".csv"; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url); } catch(err) { alert(err.message); }
  }
});
async function loadProductRanking() {
  const panel = $("rankingPanel");
  panel.classList.remove("hidden");
  panel.textContent = "Caricamento classifica...";
  try {
    const data = await api("/api/ranking");
    panel.innerHTML = `<strong>Classifica storica (unità vendute; omaggi Staff esclusi; vendite annullate escluse)</strong>` + (data.ranking.length
      ? data.ranking.map((x,i) => `<div class="ranking-row"><span>${i+1}. ${esc(x.name)}</span><b>${x.quantity}</b></div>`).join("")
      : `<p>Nessuna vendita registrata.</p>`);
  } catch (err) { panel.textContent = err.message; }
}
$("showRanking").onclick = async () => {
  const panel = $("rankingPanel");
  if (!panel.classList.contains("hidden")) { panel.classList.add("hidden"); return; }
  await loadProductRanking();
};
async function downloadProductRanking(format) {
  try {
    const response = await fetch(API_BASE + "/api/ranking." + format, {headers:authToken ? {Authorization:"Bearer "+authToken} : {}});
    if (!response.ok) {
      let message = "Download classifica non riuscito.";
      try { message = (await response.json()).error || message; } catch (_) {}
      throw new Error(message);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "classifica-prodotti." + format;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch (err) { alert(err.message); }
}
$("adminDownloadRankingPdf").onclick = () => downloadProductRanking("pdf");
$("adminDownloadRankingCsv").onclick = () => downloadProductRanking("csv");
$("reportDownloadRankingPdf").onclick = () => downloadProductRanking("pdf");
$("reportDownloadRankingCsv").onclick = () => downloadProductRanking("csv");
$("openCashButton").onclick = async () => {
  const button = $("openCashButton");
  button.disabled = true;
  button.textContent = "APERTURA IN CORSO...";
  try {
    await api("/api/cash/open", { method:"POST", body:"{}" });
    $("closedReportsPanel").classList.add("hidden");
    await refreshCash();
  } catch (err) {
    alert(err.message);
    await refreshCash().catch(() => {});
  } finally {
    button.disabled = false;
    button.textContent = "APRI CASSA";
  }
};
$("showReportsClosed").onclick = async () => {
  const panel = $("closedReportsPanel");
  panel.classList.toggle("hidden");
  if (!panel.classList.contains("hidden")) {
    try {
      const data = await api("/api/reports");
      panel.innerHTML = data.cashSessions.length ? data.cashSessions.map(c =>
        `<div class="report-row"><span><b>Cassa #${c.daily_number} - ${new Date(c.opened_at).toLocaleDateString("it-IT")}</b> · ${c.closed_at ? "Chiusa" : "Aperta"} · Aperta da: ${esc(c.opened_by_name || "Non registrato")} · Chiusa da: ${esc(c.closed_by_name || "—")} · ${money(c.revenue)} · ${c.transactions} vendite</span><span><button class="btn-action" data-pdf-id="${c.id}">PDF</button> ${["admin","resocontista"].includes(currentUser.role) ? `<button class="btn-action" data-report-id="${c.id}">CSV</button>` : ""}</span></div>`
      ).join("") : "Nessun resoconto disponibile.";
    } catch(err) { panel.textContent = err.message; }
  }
};
$("closedReportsPanel").addEventListener("click", async e => {
  const pdf=e.target.closest("button[data-pdf-id]");
  const csv=e.target.closest("button[data-report-id]");
  const target=pdf||csv;
  if(!target) return;
  const ext=pdf?"pdf":"csv";
  try {
    const response=await fetch(API_BASE+"/api/reports/"+target.dataset[ pdf ? "pdfId" : "reportId"]+"."+ext,{headers:authToken?{Authorization:"Bearer "+authToken}:{}});
    if(!response.ok) throw new Error("Download non riuscito.");
    const blob=await response.blob(), url=URL.createObjectURL(blob), link=document.createElement("a");
    link.href=url; link.download="resoconto-cassa-"+target.dataset[pdf?"pdfId":"reportId"]+"."+ext;
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  } catch(err) { alert(err.message); }
});
$("openAdminClosed").onclick = () => $("openAdmin").click();

$("closeCash").onclick = async () => {
  if (!confirm("Confermi la chiusura della cassa corrente? Lo storico delle vendite resterà conservato.")) return;
  try {
    const current = await api("/api/sales/current");
    await api(`/api/cash/close/${current.cashSession.id}`, { method:"POST", body:"{}" });
    await refreshCash();
    alert("Cassa chiusa. Per riprendere le vendite, premi APRI CASSA.");
  } catch (err) { showError(err.message); }
};

$("openAdmin").onclick = async () => {
  $("adminModal").classList.remove("hidden");
  $("adminCurrentAccount").textContent = currentUser ? `Account collegato: ${currentUser.username} · ${roleLabel(currentUser.role)}` : "Account non rilevato";
  await refreshAdmin();
};
$("closeAdmin").onclick = () => $("adminModal").classList.add("hidden");
let warehouseItems = [];
let editingCode = null;
function renderWarehouse() {
  const list = warehouseItems;
  const active = list.filter(p => p.active);
  const totalUnits = active.reduce((s, p) => s + p.stock, 0);
  const suspended = list.length - active.length;
  $("warehouseSummary").textContent = `${active.length} prodotti attivi${suspended ? ` · ${suspended} sospesi` : ""} · ${totalUnits} unità totali in magazzino`;
  $("productCategories").innerHTML = [...new Set(list.map(p => p.category))].map(c => `<option value="${esc(c)}">`).join("");
  $("warehouseList").innerHTML = `<div class="stock-bulk-actions"><button class="btn-action" data-apply-all-stock>Applica a tutti</button><small class="muted">Applica insieme tutte le quantità inserite nei prodotti.</small></div>` + (list.length ? list.map(p => {
    if (p.code === editingCode) {
      return `<div class="admin-row edit-row">
        <span class="edit-fields">
          <label>Nome<input data-edit="name" value="${esc(p.name)}" placeholder="Nome" maxlength="60"></label>
          <label>Codice / barcode<input data-edit="code" value="${esc(p.code)}" placeholder="Codice / barcode" maxlength="40" inputmode="numeric"></label>
          <label>Prezzo €<input data-edit="price" type="number" step="0.01" min="0" inputmode="decimal" value="${p.price}" placeholder="Prezzo €"></label>
          <label>Categoria<input data-edit="category" list="productCategories" value="${esc(p.category)}" placeholder="Categoria" maxlength="30"></label>
        </span>
        <span class="stock-form">
          <button class="btn-action" data-save-product="${esc(p.code)}">Salva</button>
          <button class="btn-danger" data-cancel-edit="1">Annulla</button>
        </span></div>`;
    }
    const cls = p.stock <= 0 ? "empty" : p.stock <= 10 ? "low" : "";
    return `<div class="admin-row${p.active ? "" : " suspended"}">
      <span><b>${esc(p.name)}</b>${p.active ? "" : ` <span class="suspended-tag">SOSPESO</span>`} · ${esc(p.category)} · ${money(p.price)}<br><small class="muted">Codice: ${esc(p.code)}</small></span>
      <span class="stock-form">
        <span class="stock-badge ${cls}" title="Unità in magazzino">${p.stock}</span>
        <input type="number" step="1" placeholder="± quantità" title="Positivo per aggiungere, negativo per togliere (es. -3 se scaduti)" data-stock-input="${esc(p.code)}">
        <button class="btn-action" data-add-stock="${esc(p.code)}">Applica</button>
        <button class="btn-action" data-edit-product="${esc(p.code)}">Modifica</button>
        <button class="btn-action" data-gift-allowed="${esc(p.code)}" data-allowed="${p.staffGiftAllowed !== false}">${p.staffGiftAllowed !== false ? "Staff: consentito" : "Staff: vietato"}</button>
        <button class="btn-danger" data-toggle-product="${esc(p.code)}" data-active="${p.active ? "false" : "true"}">${p.active ? "Sospendi" : "Riattiva"}</button>
        <button class="btn-danger" data-delete-product="${esc(p.code)}">Elimina</button>
      </span></div>`;
  }).join("") : "Nessun prodotto in magazzino.");
}
async function refreshWarehouse() {
  const data = await api("/api/admin/warehouse");
  warehouseItems = data.products;
  renderWarehouse();
}
// Vista Resocontista: elenco del magazzino in sola lettura.
async function loadWarehouseReadOnly() {
  const panel = $("warehousePanel");
  panel.textContent = "Caricamento magazzino...";
  try {
    const list = (await api("/api/admin/warehouse")).products;
    const totalUnits = list.filter(p => p.active).reduce((s, p) => s + p.stock, 0);
    panel.innerHTML = `<strong>Magazzino</strong><div class="muted warehouse-summary">${list.length} prodotti · ${totalUnits} unità totali (prodotti attivi)</div>` + (list.length
      ? list.map(p => {
          const cls = p.stock <= 0 ? "empty" : p.stock <= 10 ? "low" : "";
          return `<div class="report-row warehouse-row${p.active ? "" : " suspended"}"><span><b>${esc(p.name)}</b>${p.active ? "" : ` <span class="suspended-tag">SOSPESO</span>`} · ${esc(p.category)} · ${money(p.price)}<br><small class="muted">Codice: ${esc(p.code)}</small></span><span class="stock-badge ${cls}" title="Unità in magazzino">${p.stock}</span></div>`;
        }).join("")
      : "<p>Nessun prodotto in magazzino.</p>");
  } catch (err) { panel.textContent = err.message; }
}
async function refreshPosProducts() {
  if (currentUser && currentUser.role === "magazziniere") return; // il Magazziniere non usa la cassa
  products = (await api("/api/products")).products;
  renderProducts();
}
async function refreshExpiredProductReports() {
  const panel = $("expiredProductReports");
  if (!panel) return;
  try {
    const data = await api("/api/expired-products");
    panel.innerHTML = data.reports.length ? data.reports.map(r => `
      <div class="admin-row">
        <span><b>${esc(r.product_name)}</b> · Barcode: ${esc(r.product_code)} · <b>${r.quantity} scaduti</b><br><small class="muted">Segnalato da ${esc(r.reported_by_name || "Cassiere")} · ${new Date(r.reported_at).toLocaleString("it-IT")}</small></span>
        <button class="btn-success" data-resolve-expired="${r.id}">Segna gestita</button>
      </div>`).join("") : '<p class="muted">Nessuna segnalazione aperta.</p>';
  } catch (err) { panel.textContent = err.message; }
}
$("expiredProductReports").addEventListener("click", async e => {
  const button = e.target.closest("[data-resolve-expired]");
  if (!button) return;
  if (!confirm("Confermi che i prodotti scaduti sono già stati tolti manualmente dal magazzino?")) return;
  try { await api(`/api/expired-products/${button.dataset.resolveExpired}/resolve`, { method:"POST", body:"{}" }); await refreshExpiredProductReports(); }
  catch (err) { alert(err.message); }
});
async function openExpiredProductReminder() {
  // Dati freschi dal server: la quantità segnalabile dipende dalle scorte attuali.
  try { if (!simulationMode) await refreshPosProducts(); } catch (err) { return showError(err.message); }
  const available = products.filter(p => Number(p.stock) > 0);
  if (!available.length) return showError("Nessun prodotto con scorte da segnalare: tutti i prodotti sono esauriti.");
  const select = $("expiredProductSelect");
  select.innerHTML = available.map(p => `<option value="${esc(p.code)}">${esc(p.name)} · disponibili: ${p.stock}</option>`).join("");
  $("expiredProductQuantity").value = "";
  $("expiredProductQuantity").max = available[0].stock;
  $("expiredProductAvailability").textContent = `Disponibili: ${available[0].stock}`;
  $("expiredProductModal").classList.remove("hidden");
}
$("reportExpiredProduct").onclick = openExpiredProductReminder;
if ($("reportExpiredProductAdmin")) $("reportExpiredProductAdmin").onclick = openExpiredProductReminder;
$("expiredProductSelect").addEventListener("change", () => {
  const p = products.find(x => x.code === $("expiredProductSelect").value);
  $("expiredProductQuantity").value = "";
  $("expiredProductQuantity").max = p?.stock || 0;
  $("expiredProductAvailability").textContent = p ? `Disponibili: ${p.stock}` : "";
});
$("cancelExpiredProduct").onclick = () => $("expiredProductModal").classList.add("hidden");
$("submitExpiredProduct").onclick = async () => {
  const product = products.find(p => p.code === $("expiredProductSelect").value);
  const quantity = Number($("expiredProductQuantity").value);
  if (!product || !Number.isInteger(quantity) || quantity <= 0 || quantity > product.stock) {
    if (product && product.stock <= 0) return showError(product.name + ": non ci sono pezzi in magazzino da segnalare.");
    return showError(`Inserisci una quantità intera da 1 a ${product?.stock ?? 0}.`);
  }
  try {
    await api("/api/expired-products", { method:"POST", body:JSON.stringify({ code:product.code, quantity }) });
    $("expiredProductModal").classList.add("hidden");
    showError("Segnalazione inviata. Il magazzino e il totale della cassa non sono stati modificati.");
  } catch (err) { showError(err.message); }
};
async function loadLoginAttempts() {
 const panel=$("loginAttemptsPanel"),list=$("loginAttemptsList");panel.classList.remove("hidden");list.innerHTML='<div class="muted">Caricamento…</div>';
 try{const data=await api("/api/admin/login-attempts");list.innerHTML=data.attempts.length?data.attempts.map(x=>`<div class="admin-row access-log-row"><span><b>${esc(x.username)}</b> · ${x.succeeded?"Riuscito":"Fallito"}<br><small>${new Date(x.attempted_at).toLocaleString("it-IT")}</small></span></div>`).join(""):'<div class="muted">Nessun tentativo registrato.</div>';}
 catch(err){list.innerHTML='<div class="error-msg">'+esc(err.message)+'</div>';}
}
async function downloadLoginAttempts(format){
 try{const r=await fetch(API_BASE+"/api/admin/login-attempts."+format,{headers:authToken?{Authorization:"Bearer "+authToken}:{}});if(!r.ok)throw new Error("Download non riuscito.");const blob=await r.blob(),url=URL.createObjectURL(blob),link=document.createElement("a");link.href=url;link.download="tentativi-accesso."+format;document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);}
 catch(err){alert(err.message);}
}
$("showLoginAttempts").addEventListener("click",loadLoginAttempts);
$("downloadLoginAttemptsCsv").addEventListener("click",()=>downloadLoginAttempts("csv"));
$("downloadLoginAttemptsPdf").addEventListener("click",()=>downloadLoginAttempts("pdf"));

async function loadAccessLogs() {
  const panel = $("accessLogsPanel");
  const list = $("accessLogsList");
  panel.classList.remove("hidden");
  list.innerHTML = '<div class="muted">Caricamento registro aperture…</div>';
  try {
    const data = await api("/api/admin/access-logs");
    list.innerHTML = data.logs.length ? data.logs.map(log => `
      <div class="admin-row access-log-row">
        <span><b>${esc(log.username)}</b> · ${esc(log.role)}<br><small>${new Date(log.logged_in_at).toLocaleString("it-IT")}</small></span>
      </div>`).join("") : '<div class="muted">Nessuna apertura registrata.</div>';
    $("showAccessLogs").textContent = "Aggiorna registro aperture";
  } catch (err) {
    list.innerHTML = '<div class="error-msg">' + esc(err.message) + '</div>';
  }
}
async function downloadAccessLogs(format) {
  try {
    const response = await fetch(API_BASE + "/api/admin/access-logs." + format, { headers: authToken ? { Authorization: "Bearer " + authToken } : {} });
    if (!response.ok) {
      let message = "Download non riuscito.";
      try { message = (await response.json()).error || message; } catch (_) {}
      throw new Error(message);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "registro-aperture." + format;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch (err) { alert(err.message); }
}
$("showAccessLogs").addEventListener("click", loadAccessLogs);
$("downloadAccessLogsCsv").addEventListener("click", () => downloadAccessLogs("csv"));
$("downloadAccessLogsPdf").addEventListener("click", () => downloadAccessLogs("pdf"));

async function refreshAdmin() {
  await refreshWarehouse();
  await refreshExpiredProductReports();
  if (currentUser.role === "magazziniere") return; // account e storico casse sono solo per gli admin
  const [usersData, cashData] = await Promise.all([api("/api/admin/users"), api("/api/admin/cash-sessions")]);
  $("adminUsers").innerHTML = usersData.users.map(u => `
    <div class="admin-row"><span><b>${esc(u.username)}</b> · ${esc(roleLabel(u.role))} · ${u.active ? "Attivo" : "Disattivato"}</span>
    <span><button class="btn-danger" data-user-id="${u.id}" data-active="${u.active ? "false":"true"}">${u.active ? "Disattiva":"Riattiva"}</button> <button class="btn-action" data-password-user="${u.id}" data-username="${esc(u.username)}">Cambia password</button> <button class="btn-danger" data-delete-user="${u.id}" ${u.active ? "disabled title=\"Disattiva prima l’account\"":""}>Elimina</button></span></div>`).join("");
  $("adminCashSessions").innerHTML = cashData.cashSessions.map(c => `
    <div class="admin-row"><span><b>Cassa #${c.daily_number} - ${new Date(c.opened_at).toLocaleDateString("it-IT")}</b> · ${c.closed_at ? "Chiusa" : "Aperta"} · Aperta da: ${esc(c.opened_by_name || "Non registrato")} · Chiusa da: ${esc(c.closed_by_name || "—")} · ${money(c.revenue)} · ${c.transactions} transazioni</span>
    ${c.closed_at ? `<button class="btn-danger" data-delete-admin-cash="${c.id}">Elimina cassa</button>` : `<button class="btn-danger" data-cash-id="${c.id}">Chiudi cassa</button>`}</div>`).join("");
}
$("newUserForm").addEventListener("submit", async e => {
  e.preventDefault();
  try {
    await api("/api/admin/users", { method:"POST", body:JSON.stringify({ username:$("newUsername").value, password:$("newPassword").value, role:$("newRole").value }) });
    $("newUserForm").reset(); await refreshAdmin(); alert("Account creato.");
  } catch (err) { alert(err.message); }
});
$("newProductForm").addEventListener("submit", async e => {
  e.preventDefault();
  try {
    await api("/api/admin/warehouse/products", { method:"POST", body:JSON.stringify({
      code:$("newProductCode").value, name:$("newProductName").value, price:$("newProductPrice").value,
      category:$("newProductCategory").value, stock:$("newProductStock").value
    }) });
    $("newProductForm").reset(); $("newProductStock").value = "0";
    await refreshWarehouse();
    if (!simulationMode) await refreshPosProducts();
  } catch (err) { alert(err.message); }
});
$("warehouseList").addEventListener("click", async e => {
  const applyAll = e.target.closest("button[data-apply-all-stock]");
  if (applyAll) {
    const changes = [];
    for (const input of $("warehouseList").querySelectorAll("input[data-stock-input]")) {
      if (input.value.trim() === "") continue;
      const quantity = Number(input.value);
      if (!Number.isInteger(quantity) || quantity === 0 || Math.abs(quantity) > 1000000) {
        alert("Controlla le quantità: inserisci solo numeri interi diversi da zero (massimo 1.000.000 in valore assoluto).");
        input.focus();
        return;
      }
      changes.push({ code: input.dataset.stockInput, quantity });
    }
    if (!changes.length) return alert("Inserisci prima le quantità nei prodotti da aggiornare.");
    const summary = changes.map(x => {
      const product = warehouseItems.find(p => p.code === x.code);
      return `${product ? product.name : x.code}: ${x.quantity > 0 ? "+" : ""}${x.quantity}`;
    }).join("\n");
    if (!confirm("Applicare tutte queste variazioni di magazzino?\n\n" + summary)) return;
    applyAll.disabled = true;
    try {
      await api("/api/admin/warehouse/stock/bulk", { method:"POST", body:JSON.stringify({ changes }) });
      await refreshWarehouse();
      alert("Tutte le quantità sono state aggiornate.");
    } catch (err) {
      alert(err.message);
    } finally {
      applyAll.disabled = false;
    }
    return;
  }
  const edit = e.target.closest("button[data-edit-product]");
  if (edit) { editingCode = edit.dataset.editProduct; renderWarehouse(); return; }
  if (e.target.closest("button[data-cancel-edit]")) { editingCode = null; renderWarehouse(); return; }
  const save = e.target.closest("button[data-save-product]");
  if (save) {
    const row = save.closest(".admin-row");
    const field = k => row.querySelector(`[data-edit="${k}"]`).value;
    try {
      await api(`/api/admin/warehouse/products/${encodeURIComponent(save.dataset.saveProduct)}`, { method:"PATCH", body:JSON.stringify({
        name:field("name"), code:field("code"), price:field("price"), category:field("category")
      }) });
      editingCode = null;
      await refreshWarehouse();
      if (!simulationMode) await refreshPosProducts();
    } catch (err) { alert(err.message); }
    return;
  }
  const gift = e.target.closest("button[data-gift-allowed]");
  if (gift) {
    try {
      await api(`/api/admin/warehouse/products/${encodeURIComponent(gift.dataset.giftAllowed)}`, { method:"PATCH", body:JSON.stringify({ staffGiftAllowed: gift.dataset.allowed !== "true" }) });
      await refreshWarehouse();
      if (!simulationMode) await refreshPosProducts();
    } catch (err) { alert(err.message); }
    return;
  }
  const toggle = e.target.closest("button[data-toggle-product]");
  if (toggle) {
    const suspend = toggle.dataset.active === "false";
    if (suspend && !confirm("Sospendere questo prodotto? Sparirà dalla cassa ma resterà in magazzino e potrai riattivarlo.")) return;
    try {
      await api(`/api/admin/warehouse/products/${encodeURIComponent(toggle.dataset.toggleProduct)}`, { method:"PATCH", body:JSON.stringify({ active: toggle.dataset.active === "true" }) });
      await refreshWarehouse();
      if (!simulationMode) await refreshPosProducts();
    } catch (err) { alert(err.message); }
    return;
  }
  const del = e.target.closest("button[data-delete-product]");
  if (del) {
    if (!confirm("Eliminare definitivamente questo prodotto dal magazzino? Lo storico delle vendite resterà conservato. L'operazione non si può annullare.")) return;
    try {
      await api(`/api/admin/warehouse/products/${encodeURIComponent(del.dataset.deleteProduct)}`, { method:"DELETE" });
      if (editingCode === del.dataset.deleteProduct) editingCode = null;
      await refreshWarehouse();
      if (!simulationMode) await refreshPosProducts();
    } catch (err) { alert(err.message); }
    return;
  }
  const b = e.target.closest("button[data-add-stock]");
  if (!b) return;
  const code = b.dataset.addStock;
  const input = Array.from($("warehouseList").querySelectorAll("input[data-stock-input]")).find(i => i.dataset.stockInput === code);
  const quantity = Number(input.value);
  if (!Number.isInteger(quantity) || quantity === 0) return alert("Inserisci una quantità intera (usa un numero negativo per correggere).");
  try {
    await api(`/api/admin/warehouse/products/${encodeURIComponent(code)}/stock`, { method:"POST", body:JSON.stringify({ quantity }) });
    await refreshWarehouse();
  } catch (err) { alert(err.message); }
});
let passwordUserId = null;
$("cancelPasswordChange").onclick = () => { $("passwordModal").classList.add("hidden"); $("newPasswordA").value = ""; $("newPasswordB").value = ""; passwordUserId = null; };
$("passwordForm").addEventListener("submit", async e => {
  e.preventDefault();
  const a = $("newPasswordA").value, b = $("newPasswordB").value;
  if (a.length < 12) return alert("La nuova password deve avere almeno 12 caratteri.");
  if (a !== b) return alert("Le due password non coincidono.");
  try {
    await api(`/api/admin/users/${passwordUserId}/password`, { method:"PATCH", body:JSON.stringify({ newPassword:a }) });
    $("cancelPasswordChange").onclick();
    alert("Password aggiornata. L’utente dovrà accedere di nuovo.");
  } catch (err) { alert(err.message); }
});
$("adminUsers").addEventListener("click", async e => {
  const del=e.target.closest("button[data-delete-user]");
  if(del){const id=del.dataset.deleteUser;const checks=["Confermi di voler eliminare questo account? (1/4)","Lo storico rimarrà conservato, ma l’account non sarà più accessibile. (2/4)","Confermi che l’account è già disattivato? (3/4)","ULTIMA CONFERMA: eliminare definitivamente l’account? (4/4)"];for(const q of checks){if(!confirm(q))return;}try{await api(`/api/admin/users/${id}`,{method:"DELETE"});await refreshAdmin();alert("Account eliminato. Lo storico è stato conservato.");}catch(err){alert(err.message);}return;}
  const passwordButton=e.target.closest("button[data-password-user]");
  if(passwordButton){passwordUserId=passwordButton.dataset.passwordUser;$("passwordUserLabel").textContent=passwordButton.dataset.username||"";$("newPasswordA").value="";$("newPasswordB").value="";$("passwordModal").classList.remove("hidden");$("newPasswordA").focus();return;}
  const b = e.target.closest("button[data-user-id]");
  if (!b) return;
  try {
    await api(`/api/admin/users/${b.dataset.userId}`, { method:"PATCH", body:JSON.stringify({ active:b.dataset.active === "true" }) });
    await refreshAdmin();
  } catch (err) { alert(err.message); }
});
$("adminCashSessions").addEventListener("click", async e => {
  const del=e.target.closest("button[data-delete-admin-cash]");
  if(del){if(!confirm(`Eliminare definitivamente la cassa #${del.dataset.deleteAdminCash} e le vendite associate?`))return;try{await api(`/api/admin/reports/${del.dataset.deleteAdminCash}`,{method:"DELETE"});await refreshAdmin();}catch(err){alert(err.message);}return;}
  const b = e.target.closest("button[data-cash-id]");
  if (!b || !confirm(`Chiudere la cassa #${b.dataset.cashId}?`)) return;
  try { await api(`/api/cash/close/${b.dataset.cashId}`, { method:"POST", body:"{}" }); await refreshAdmin(); await refreshCash(); }
  catch (err) { alert(err.message); }
});


async function toggleSimulation(){
 if(currentUser?.role!=="admin")return;
 if(!simulationMode){if(!confirm("Avviare la simulazione? Le vendite saranno temporanee e non entreranno in resoconti o classifiche."))return;simulationMode=true;cart=[];renderCart();renderProducts();$("simulationBanner").classList.remove("hidden");$("simulationToggle").textContent="Esci dalla simulazione";$("simulationToggleClosed").textContent="Esci dalla simulazione";await api("/api/sim/current");await refreshCash();}
 else{if(!confirm("Uscire dalla simulazione? Tutte le vendite simulate verranno scartate."))return;await api("/api/sim/reset",{method:"POST",body:"{}"});simulationMode=false;cart=[];renderCart();renderProducts();$("simulationBanner").classList.add("hidden");$("simulationToggle").textContent="Avvia simulazione";$("simulationToggleClosed").textContent="Avvia simulazione";await refreshCash();}
}
$("simulationToggle").onclick=toggleSimulation;
$("simulationToggleClosed").onclick=toggleSimulation;

start();
