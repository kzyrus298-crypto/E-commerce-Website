document.documentElement.classList.add("js");
/* ===========================================================
   Banana Store - main script
   Cart (localStorage) + Checkout (POST /submit) + UI polish
   =========================================================== */

var $ = function (id) { return document.getElementById(id); };
var peso = function (n) { return '₱' + Number(n).toLocaleString('en-PH'); };

/* ---------- Catalog (display only; the server re-checks prices) ---------- */
/* The key (e.g. '3499') must match the price in index.html and app.py. */
var CATALOG = {
    '13999': { name: 'iPhone 16',            price: 13999, stockKey: 'iphone16', img: null },
    '16999': { name: 'iPhone 16 Pro 256GB',  price: 16999, stockKey: 'iphone16', img: null },
    '12999': { name: 'iPhone 15',            price: 12999, stockKey: 'iphone15', img: null },
    '14999': { name: 'iPhone 15 Plus',       price: 14999, stockKey: 'iphone15', img: null },
    '3499':  { name: 'Retro Classic-iPhone', price: 3499,  stockKey: 'retro',    img: null },
    '17999': { name: 'AirPods Max',          price: 17999, stockKey: 'airpodsmax', img: null }
};
var WARRANTY_PRICE = 999;
var VOUCHERS = { 'BANANA1000': { kind: 'flat', value: 1000 }, 'BANANAYELLOW': { kind: 'percent', value: 10 } };
var serverMode = false;   // true only when running through Flask (app.py)
var LOCAL_STOCK_KEY = 'bananaStock', LOCAL_ORDERS_KEY = 'bananaOrders', LOCAL_SUBS_KEY = 'bananaSubs';

function readLocal(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); if (v) return v; } catch (e) {}
    return fallback;
}
function writeLocal(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} }

// Default stock is merged with whatever the browser saved, so a newly added
// product never shows up as "undefined" or "Sold Out" because of old saved data.
var DEFAULT_STOCK = { iphone16: 5, iphone15: 3, retro: 4, airpodsmax: 5 };
var stock = Object.assign({}, DEFAULT_STOCK, readLocal(LOCAL_STOCK_KEY, {}));

/* ---------- Toasts ---------- */
function toast(msg, type) {
    var stack = $('toastStack');
    if (!stack) return;
    var t = document.createElement('div');
    t.className = 'toast ' + (type || 'ok');
    t.textContent = msg;
    stack.appendChild(t);
    requestAnimationFrame(function () { t.classList.add('show'); });
    setTimeout(function () {
        t.classList.remove('show');
        setTimeout(function () { t.remove(); }, 300);
    }, 2600);
}

/* ---------- Stock (from server) ---------- */
function renderStock() {
    var map = { iphone16: 'stock-16', iphone15: 'stock-15', retro: 'stock-retro', airpodsmax: 'stock-airpods' };
    Object.keys(map).forEach(function (key) {
        var el = $(map[key]);
        if (!el) return;
        el.textContent = stock[key];
        var card = el.closest('.product-card');
        if (!card) return;
        var low = stock[key] <= 0 ? 'out' : (stock[key] <= 3 ? 'low' : '');
        card.classList.toggle('is-low', low === 'low');
        card.classList.toggle('is-out', low === 'out');
        var addBtn = card.querySelector('.add-cart-btn');
        var buyBtn = card.querySelector('.buy-now-btn');
        if (addBtn) addBtn.disabled = (low === 'out');
        if (buyBtn) buyBtn.disabled = (low === 'out');
        if (buyBtn) buyBtn.textContent = (low === 'out') ? 'Sold Out' : 'Buy Now';
    });
}

function loadStock() {
    // Flask answers with JSON. Live Server / double-click does not, so we fall back to browser storage.
    fetch('/api/stock').then(function (r) {
        if (!r.ok) throw new Error('no server');
        return r.json();
    }).then(function (data) {
        serverMode = true; stock = data; renderStock(); renderCart();
    }).catch(function () {
        serverMode = false; stock = Object.assign({}, DEFAULT_STOCK, readLocal(LOCAL_STOCK_KEY, {})); renderStock(); renderCart();
    });
}

/* Offline order: same rules as the server, saved in this browser only. */
function localOrder(fields) {
    var need = {};
    order.forEach(function (i) {
        var k = CATALOG[i.model].stockKey;
        need[k] = (need[k] || 0) + i.qty;
    });
    for (var k in need) {
        if (need[k] > (stock[k] || 0)) return { ok: false, message: 'Not enough stock left for that order.', stock: stock };
    }
    for (var k2 in need) stock[k2] -= need[k2];
    writeLocal(LOCAL_STOCK_KEY, stock);

    var t = orderTotals();
    var orders = readLocal(LOCAL_ORDERS_KEY, []);
    var d = new Date();
    var yymmdd = String(d.getFullYear()).slice(2) + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
    var code = 'BNA-' + yymmdd + '-' + ('000' + (orders.length + 1)).slice(-4);
    orders.push({
        code: code, createdAt: d.toISOString(), status: 'Pending',
        name: fields.name, phone: fields.phone, email: fields.email, branch: fields.branch,
        payment: fields.pay, receiptName: fields.receiptName, notes: fields.notes,
        voucher: appliedVoucher ? appliedVoucher.code : '', warranty: $('warrantyCheck').checked,
        items: order.map(function (i) { return { model: CATALOG[i.model].name, color: i.color, qty: i.qty, unit: CATALOG[i.model].price }; }),
        subtotal: t.subtotal, warrantyFee: t.warranty, discount: t.discount, total: t.total
    });
    writeLocal(LOCAL_ORDERS_KEY, orders);
    return { ok: true, code: code, total: t.total, stock: stock };
}

function stockLeft(model) { return stock[CATALOG[model].stockKey] || 0; }

/* ---------- Cart state ---------- */
var cart = [];
try { cart = JSON.parse(localStorage.getItem('bananaCart') || '[]'); } catch (e) { cart = []; }
cart = cart.filter(function (i) { return CATALOG[i.model] && i.qty > 0; });

function saveCart() {
    try { localStorage.setItem('bananaCart', JSON.stringify(cart)); } catch (e) {}
}

function cartQtyForStockKey(key) {
    return cart.reduce(function (a, i) {
        return a + (CATALOG[i.model].stockKey === key ? i.qty : 0);
    }, 0);
}

function addToCart(model, color, img, qty) {
    qty = qty || 1;
    var key = CATALOG[model].stockKey;
    if (cartQtyForStockKey(key) + qty > (stock[key] || 0)) {
        toast('Sorry, only ' + (stock[key] || 0) + ' unit(s) left for that model.', 'err');
        return false;
    }
    var found = cart.find(function (i) { return i.model === model && i.color === color; });
    if (found) { found.qty += qty; } else { cart.push({ model: model, color: color, img: img, qty: qty }); }
    saveCart(); renderCart();
    return true;
}

function setCartQty(idx, delta) {
    var item = cart[idx];
    if (!item) return;
    var key = CATALOG[item.model].stockKey;
    if (delta > 0 && cartQtyForStockKey(key) >= (stock[key] || 0)) {
        toast('That is all the stock we have.', 'err'); return;
    }
    item.qty += delta;
    if (item.qty <= 0) cart.splice(idx, 1);
    saveCart(); renderCart();
}

function cartSubtotal() {
    var costStack = [];
    cart.forEach(function (i) { costStack.push(multiplication(CATALOG[i.model].price, i.qty)); });
    return costStack.reduce(function (acc, v) { return acc + v; }, 0);
}

function renderCart() {
    var count = cart.reduce(function (a, i) { return a + i.qty; }, 0);
    var badge = $('cartCount');
    if (badge) { badge.textContent = count; badge.classList.toggle('has-items', count > 0); }
    var head = $('cartHeadCount');
    if (head) head.textContent = count ? '(' + count + ')' : '';

    var body = $('cartBody'), foot = $('cartFoot');
    if (!body || !foot) return;

    if (!cart.length) {
        body.innerHTML = '<div class="cart-empty"><div>🍌</div><h4>Your cart is empty</h4><p>Pick a phone and it will show up here.</p>' +
            '<a href="#products" class="btn-primary" id="cartShopLink">Browse Phones</a></div>';
        foot.style.display = 'none';
        var shop = $('cartShopLink');
        if (shop) shop.addEventListener('click', closeCart);
        return;
    }
    foot.style.display = 'flex';
    body.innerHTML = cart.map(function (i, idx) {
        var c = CATALOG[i.model];
        return '<div class="cart-item">' +
            '<img src="' + (i.img || '') + '" alt="' + c.name + '">' +
            '<div class="ci-info"><h4>' + c.name + '</h4><small>Color: ' + i.color + '</small>' +
            '<div class="qty-stepper"><button type="button" data-act="dec" data-idx="' + idx + '">−</button>' +
            '<span>' + i.qty + '</span><button type="button" data-act="inc" data-idx="' + idx + '">+</button></div></div>' +
            '<div class="ci-price"><strong>' + peso(c.price * i.qty) + '</strong>' +
            '<button type="button" class="ci-remove" data-act="rm" data-idx="' + idx + '" aria-label="Remove">🗑</button></div></div>';
    }).join('');
    $('cartSubtotal').textContent = peso(cartSubtotal());
}

function openCart() { $('cartDrawer').classList.add('open'); $('cartOverlay').classList.add('open'); document.body.classList.add('no-scroll'); }
function closeCart() { $('cartDrawer').classList.remove('open'); $('cartOverlay').classList.remove('open'); document.body.classList.remove('no-scroll'); }

/* ---------- Checkout state ---------- */
var order = [];            // items in the checkout modal
var appliedVoucher = null; // {code, kind, value}

function multiplication(unitPrice, quantity) { return unitPrice * quantity; }

function orderTotals() {
    var costStack = [];
    var totalQty = 0;
    order.forEach(function (i) {
        costStack.push(multiplication(CATALOG[i.model].price, i.qty));
        totalQty += i.qty;
    });
    var subtotal = costStack.reduce(function (acc, v) { return acc + v; }, 0);
    var wc = $('warrantyCheck');
    var warranty = (wc && wc.checked) ? multiplication(WARRANTY_PRICE, totalQty) : 0;
    var discount = 0;
    if (appliedVoucher) {
        discount = appliedVoucher.kind === 'flat' ? Math.min(appliedVoucher.value, subtotal)
                                                  : Math.floor(subtotal * appliedVoucher.value / 100);
    }
    return { subtotal: subtotal, warranty: warranty, discount: discount, total: subtotal + warranty - discount };
}

function calculateOrderTotal() {
    var t = orderTotals();
    $('sumSubtotal').textContent = peso(t.subtotal);
    $('sumWarranty').textContent = peso(t.warranty);
    $('sumDiscount').textContent = '-' + peso(t.discount);
    $('computedTotal').textContent = peso(t.total);
}

function renderOrderItems() {
    var box = $('checkoutItems');
    if (!order.length) {
        box.innerHTML = '<p class="co-empty">Walang item pa. Pumili ng model sa baba.</p>';
    } else {
        box.innerHTML = order.map(function (i, idx) {
            var c = CATALOG[i.model];
            return '<div class="co-item"><img src="' + (i.img || '') + '" alt="' + c.name + '">' +
                '<div class="co-info"><strong>' + c.name + '</strong><small>Color: ' + i.color + ' · ' + peso(c.price) + ' each</small></div>' +
                '<div class="qty-stepper"><button type="button" data-act="dec" data-idx="' + idx + '">−</button>' +
                '<span>' + i.qty + '</span><button type="button" data-act="inc" data-idx="' + idx + '">+</button></div>' +
                '<button type="button" class="ci-remove" data-act="rm" data-idx="' + idx + '" aria-label="Remove">✕</button></div>';
        }).join('');
    }
    calculateOrderTotal();
}

function orderQtyForStockKey(key) {
    return order.reduce(function (a, i) { return a + (CATALOG[i.model].stockKey === key ? i.qty : 0); }, 0);
}

function addToOrder(model, color, img, qty) {
    var key = CATALOG[model].stockKey;
    if (orderQtyForStockKey(key) + qty > (stock[key] || 0)) {
        toast('Only ' + (stock[key] || 0) + ' unit(s) left for that model.', 'err');
        return;
    }
    var found = order.find(function (i) { return i.model === model && i.color === color; });
    if (found) found.qty += qty; else order.push({ model: model, color: color, img: img, qty: qty });
    renderOrderItems();
}

function clearErrors() {
    document.querySelectorAll('.field-error').forEach(function (e) { e.textContent = ''; });
    document.querySelectorAll('.form-control.invalid').forEach(function (e) { e.classList.remove('invalid'); });
}

function showFieldError(id, msg) {
    var small = document.querySelector('.field-error[data-for="' + id + '"]');
    if (small) small.textContent = msg;
    var el = $(id);
    if (el && el.classList) el.classList.add('invalid');
}

function openCheckout(items) {
    order = items.slice();
    appliedVoucher = null;
    $('voucherMsg').textContent = '';
    $('voucherMsg').className = 'voucher-msg';
    $('voucherInput').value = '';
    clearErrors();
    renderOrderItems();
    $('checkoutModal').classList.add('active');
    document.body.classList.add('no-scroll');
}

function closeCheckout() {
    $('checkoutModal').classList.remove('active');
    document.body.classList.remove('no-scroll');
}

/* ---------- Product card buttons ---------- */
function cardInfo(card) {
    var imgEl = card.querySelector('.product-img');
    var colorEl = card.querySelector('.color-name');
    return {
        model: card.dataset.model,
        color: colorEl ? colorEl.textContent.trim() : 'Default',
        img: imgEl ? imgEl.getAttribute('src') : ''
    };
}

document.querySelectorAll('.add-cart-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
        var card = btn.closest('.product-card');
        var info = cardInfo(card);
        if (!addToCart(info.model, info.color, info.img, 1)) return;

        var orig = 'Add to Cart';
        btn.textContent = 'Added ✓';
        btn.classList.add('added');
        setTimeout(function () { btn.textContent = orig; btn.classList.remove('added'); }, 1400);

        var pill = $('cartBtn');
        pill.classList.remove('bump'); void pill.offsetWidth; pill.classList.add('bump');
        toast(CATALOG[info.model].name + ' (' + info.color + ') added to cart 🛍️');
    });
});

document.querySelectorAll('.buy-now-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
        var info = cardInfo(btn.closest('.product-card'));
        openCheckout([{ model: info.model, color: info.color, img: info.img, qty: 1 }]);
    });
});

document.querySelectorAll('.color-swatches').forEach(function (group) {
    group.querySelectorAll('.swatch').forEach(function (sw) {
        sw.addEventListener('click', function () {
            var card = group.closest('.product-card');
            var img = card.querySelector('.product-img');
            var cname = card.querySelector('.color-name');
            if (sw.dataset.img) img.src = sw.dataset.img;
            if (cname && sw.dataset.color) cname.textContent = sw.dataset.color;
            group.querySelectorAll('.swatch').forEach(function (s) { s.classList.remove('selected'); });
            sw.classList.add('selected');
        });
    });
});

/* ---------- Cart drawer events ---------- */
$('cartBtn').addEventListener('click', openCart);
$('cartCloseBtn').addEventListener('click', closeCart);
$('cartOverlay').addEventListener('click', closeCart);
$('cartClearBtn').addEventListener('click', function () { cart = []; saveCart(); renderCart(); });

$('cartBody').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-act]');
    if (!b) return;
    var idx = parseInt(b.dataset.idx, 10);
    if (b.dataset.act === 'inc') setCartQty(idx, 1);
    else if (b.dataset.act === 'dec') setCartQty(idx, -1);
    else if (b.dataset.act === 'rm') { cart.splice(idx, 1); saveCart(); renderCart(); }
});

$('cartCheckoutBtn').addEventListener('click', function () {
    if (!cart.length) return;
    closeCart();
    openCheckout(cart.map(function (i) { return { model: i.model, color: i.color, img: i.img, qty: i.qty }; }));
});

/* ---------- Checkout modal events ---------- */
$('closeCheckoutBtn').addEventListener('click', closeCheckout);
$('checkoutModal').addEventListener('click', function (e) { if (e.target === $('checkoutModal')) closeCheckout(); });

$('checkoutItems').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-act]');
    if (!b) return;
    var idx = parseInt(b.dataset.idx, 10), item = order[idx];
    if (!item) return;
    var key = CATALOG[item.model].stockKey;
    if (b.dataset.act === 'inc') {
        if (orderQtyForStockKey(key) >= (stock[key] || 0)) { toast('That is all the stock we have.', 'err'); return; }
        if (item.qty >= 10) { toast('Max of 10 per model.', 'err'); return; }
        item.qty++;
    } else if (b.dataset.act === 'dec') {
        item.qty--; if (item.qty <= 0) order.splice(idx, 1);
    } else { order.splice(idx, 1); }
    renderOrderItems();
});

$('addModelBtn').addEventListener('click', function () {
    var model = $('modelSelect').value;
    var cardImg = document.querySelector('.product-card[data-stock-key="' + CATALOG[model].stockKey + '"] .product-img');
    addToOrder(model, 'Default', cardImg ? cardImg.getAttribute('src') : '', 1);
});

$('warrantyCheck').addEventListener('change', calculateOrderTotal);

$('applyVoucherBtn').addEventListener('click', function () {
    var code = $('voucherInput').value.trim().toUpperCase();
    var msg = $('voucherMsg');
    if (VOUCHERS[code]) {
        appliedVoucher = { code: code, kind: VOUCHERS[code].kind, value: VOUCHERS[code].value };
        msg.textContent = '✅ ' + code + ' applied!';
        msg.className = 'voucher-msg ok';
    } else {
        appliedVoucher = null;
        msg.textContent = '❌ Invalid voucher code.';
        msg.className = 'voucher-msg err';
    }
    calculateOrderTotal();
});

/* ---------- Payment methods ---------- */
var PAY_INFO = {
    gcash:     { badge: 'gcash', label: 'GCash', lines: ['<strong>Account Name:</strong> Banana Gadgets Official', '<strong>GCash Number:</strong> <code>0917-882-2980</code>'], tip: '💡 Mag-send ng exact amount at i-upload ang screenshot sa ibaba.' },
    maya:      { badge: 'maya', label: 'Maya', lines: ['<strong>Account Name:</strong> Banana Store Laguna', '<strong>Maya Mobile:</strong> <code>0918-944-2262</code>'], tip: '💡 I-send ang payment via Maya QR / Number at i-save ang resibo.' },
    bdo:       { badge: 'bdo', label: 'BDO Unibank', lines: ['<strong>Account Name:</strong> Banana Retail Philippines Inc.', '<strong>Savings Account:</strong> <code>0041-8890-2134</code>'], tip: '💡 Bank transfer via InstaPay/PESONet. Upload deposit slip or receipt.' },
    bpi:       { badge: 'bpi', label: 'BPI', lines: ['<strong>Account Name:</strong> Banana Retail Philippines Inc.', '<strong>Account Number:</strong> <code>2489-1102-34</code>'], tip: '💡 Bank transfer via BPI Online / Mobile app. Upload transfer slip.' },
    unionbank: { badge: 'unionbank', label: 'UnionBank', lines: ['<strong>Account Name:</strong> Karl Zyrus - Banana Hub', '<strong>Account Number:</strong> <code>1094-5521-8890</code>'], tip: '💡 Real-time transfer supported via InstaPay.' },
    metrobank: { badge: 'metrobank', label: 'Metrobank', lines: ['<strong>Account Name:</strong> Banana Retail PH', '<strong>Account Number:</strong> <code>2190-3341-9912</code>'], tip: '💡 Attach proof of transfer below.' },
    card:      { badge: 'card', label: 'Visa / Mastercard', lines: ['Secure 256-bit encrypted card checkout.'], tip: 'Demo lang ito: hindi sine-save ang card details.' },
    cod:       { badge: 'cod-badge', label: 'Cash on Delivery', lines: ['Bayaran ang order pagdating ng courier sa iyong bahay o branch.'], tip: '⚠️ Applicable for Metro Manila, Calamba, and Laguna areas only.', cls: 'cod' }
};
var NEEDS_RECEIPT = ['gcash', 'maya', 'bdo', 'bpi', 'unionbank', 'metrobank'];

$('paymentMethod').addEventListener('change', function () {
    var sel = this.value, info = PAY_INFO[sel];
    $('cardFields').style.display = (sel === 'card') ? 'block' : 'none';
    $('receiptGroup').style.display = (NEEDS_RECEIPT.indexOf(sel) > -1) ? 'block' : 'none';
    $('paymentInstructions').innerHTML = info
        ? '<div class="pay-info-card ' + (info.cls || '') + '"><span class="pay-badge ' + info.badge + '">' + info.label + '</span>' +
          info.lines.map(function (l) { return '<p>' + l + '</p>'; }).join('') + '<small>' + info.tip + '</small></div>'
        : '<em>Pumili ng Payment Method sa itaas para makita ang detalye ng pagbabayad.</em>';
});

/* ---------- Submit (POST /submit) ---------- */
$('calcForm').addEventListener('submit', function (e) {
    e.preventDefault();
    clearErrors();
    var ok = true;

    if (!order.length) { toast('Add at least one phone to your order.', 'err'); return; }

    var name = $('fullName').value.trim();
    var phone = $('phoneInput').value.replace(/[\s-]/g, '');
    var email = $('emailInput').value.trim();
    var branch = $('branchInput').value.trim();
    var pay = $('paymentMethod').value;

    if (name.length < 2) { showFieldError('fullName', 'Please enter your full name.'); ok = false; }
    if (!/^(09\d{9}|\+639\d{9})$/.test(phone)) { showFieldError('phoneInput', 'Use a PH mobile number (09XXXXXXXXX).'); ok = false; }
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { showFieldError('emailInput', 'That email does not look right.'); ok = false; }
    if (branch.length < 2) { showFieldError('branchInput', 'Pick or type a branch / delivery area.'); ok = false; }
    if (!pay) { showFieldError('paymentMethod', 'Choose a payment method.'); ok = false; }

    var file = $('paymentReceipt').files[0];
    if (NEEDS_RECEIPT.indexOf(pay) > -1) {
        if (!file) { showFieldError('paymentReceipt', 'Please upload your proof of payment.'); ok = false; }
        else if (file.size > 5 * 1024 * 1024) { showFieldError('paymentReceipt', 'File is too big (max 5MB).'); ok = false; }
    }
    if (!$('termsCheck').checked) { showFieldError('termsCheck', 'You need to agree to the terms.'); ok = false; }

    if (!ok) {
        toast('Please fix the highlighted fields.', 'err');
        var firstBad = document.querySelector('.form-control.invalid, .field-error:not(:empty)');
        if (firstBad) firstBad.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
    }

    var fd = new FormData();
    fd.append('items', JSON.stringify(order.map(function (i) { return { model: i.model, color: i.color, qty: i.qty }; })));
    fd.append('full_name', name);
    fd.append('phone', phone);
    fd.append('email', email);
    fd.append('branch', branch);
    fd.append('payment_method', pay);
    fd.append('notes', $('orderNotes').value.trim());
    fd.append('voucher', appliedVoucher ? appliedVoucher.code : '');
    if ($('warrantyCheck').checked) fd.append('warranty', 'on');
    if ($('termsCheck').checked) fd.append('terms', 'on');
    if (file && NEEDS_RECEIPT.indexOf(pay) > -1) fd.append('receipt', file);

    var btn = $('placeOrderBtn');
    btn.disabled = true; btn.textContent = 'Placing order...';

    var fields = { name: name, phone: phone, email: email, branch: branch, pay: pay, notes: $('orderNotes').value.trim(), receiptName: file ? file.name : '' };

    fetch('/submit', { method: 'POST', body: fd })
        .then(function (r) { return r.json().then(function (data) { serverMode = true; return { status: r.status, data: data }; }); })
        .catch(function (err) {
            if (serverMode) throw err;   // Flask was working before, so this is a real network problem
            return { status: 200, data: localOrder(fields) };   // no server: save in the browser instead
        })
        .then(function (res) {
            var d = res.data;
            if (d.ok) {
                stock = d.stock; renderStock();
                // remove ordered items from the cart
                cart = cart.filter(function (c) {
                    return !order.some(function (o) { return o.model === c.model && o.color === c.color; });
                });
                saveCart(); renderCart();
                $('calcForm').reset();
                $('cardFields').style.display = 'none';
                $('paymentInstructions').innerHTML = '<em>Pumili ng Payment Method sa itaas para makita ang detalye ng pagbabayad.</em>';
                closeCheckout();
                $('successCode').textContent = d.code;
                $('successTotal').textContent = peso(d.total);
                $('successModal').classList.add('active');
            } else {
                if (d.stock) { stock = d.stock; renderStock(); }
                if (d.errors) Object.keys(d.errors).forEach(function (k) { showFieldError(k, d.errors[k]); });
                toast(d.message || 'Something went wrong.', 'err');
            }
        })
        .catch(function () { toast('Cannot reach the server. Check your Wi-Fi.', 'err'); })
        .then(function () { btn.disabled = false; btn.textContent = 'Place Order Now 🚀'; });
});

$('successCloseBtn').addEventListener('click', function () { $('successModal').classList.remove('active'); });

/* ---------- Nav links that open checkout ---------- */
function quickOrder(e) {
    e.preventDefault();
    if (cart.length) { openCart(); return; }
    var card = document.querySelector('.product-card');
    var info = cardInfo(card);
    openCheckout([{ model: info.model, color: info.color, img: info.img, qty: 1 }]);
}
if ($('orderNowNav')) $('orderNowNav').addEventListener('click', quickOrder);
if ($('footerOrderLink')) $('footerOrderLink').addEventListener('click', quickOrder);

/* ---------- Mobile menu ---------- */
var mobileMenuBtn = $('mobileMenuBtn'), navLinks = $('navLinks');
if (mobileMenuBtn && navLinks) {
    mobileMenuBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        mobileMenuBtn.classList.toggle('active');
        navLinks.classList.toggle('active');
    });
    document.addEventListener('click', function (e) {
        if (!navLinks.contains(e.target) && !mobileMenuBtn.contains(e.target)) {
            mobileMenuBtn.classList.remove('active'); navLinks.classList.remove('active');
        }
    });
    navLinks.querySelectorAll('a, button').forEach(function (item) {
        item.addEventListener('click', function () {
            mobileMenuBtn.classList.remove('active'); navLinks.classList.remove('active');
        });
    });
}

/* ---------- Keyboard: secret Y + Escape ---------- */
document.addEventListener('keydown', function (e) {
    var tag = (e.target.tagName || '').toUpperCase();
    var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;

    if (e.key === 'Escape') {
        $('pdfModal').classList.remove('active');
        $('successModal').classList.remove('active');
        closeCheckout(); closeCart();
        return;
    }
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'y' || e.key === 'Y')) {
        toast('🎉 Secret unlocked! Use code BANANAYELLOW for 10% OFF at checkout.');
    }
});

/* ---------- Voucher reveal, PDF modal ---------- */
var revealBtn = $('revealVoucherBtn'), voucherBox = $('voucherBox');
if (revealBtn && voucherBox) revealBtn.addEventListener('click', function () { voucherBox.classList.toggle('reveal'); });

var pdfModal = $('pdfModal');
if ($('openPdfBtn')) $('openPdfBtn').addEventListener('click', function () { pdfModal.classList.add('active'); });
if ($('closePdfBtn')) $('closePdfBtn').addEventListener('click', function () { pdfModal.classList.remove('active'); });
pdfModal.addEventListener('click', function (e) { if (e.target === pdfModal) pdfModal.classList.remove('active'); });

/* ---------- FAQ accordion ---------- */
document.querySelectorAll('.faq-question').forEach(function (btn) {
    btn.addEventListener('click', function () { btn.closest('.faq-item').classList.toggle('active'); });
});

/* ---------- Newsletter (POST /subscribe) ---------- */
var newsletterForm = $('newsletterForm');
if (newsletterForm) {
    newsletterForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var msg = $('newsletterMsg');
        var email = $('newsletterEmail').value.trim().toLowerCase();
        function localSubscribe() {
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, message: 'Please enter a valid email.' };
            var subs = readLocal(LOCAL_SUBS_KEY, []);
            if (subs.indexOf(email) > -1) return { ok: true, message: "You're already on the VIP list. Salamat!" };
            subs.push(email); writeLocal(LOCAL_SUBS_KEY, subs);
            return { ok: true, message: "Salamat! We'll notify " + email + ' about new drops.' };
        }
        fetch('/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: email })
        }).then(function (r) { return r.json(); })
          .catch(function () { return localSubscribe(); })
          .then(function (d) {
            msg.textContent = d.message;
            msg.style.color = d.ok ? '' : '#ff8a80';
            if (d.ok) newsletterForm.reset();
        });
    });
}

/* ---------- Slideshow ---------- */
var track = document.querySelector('.slides-track');
var slides = document.querySelectorAll('.slides-track .slide');
var dotsContainer = $('slideshowDots');
var currentSlide = 0, slideTimer = null;

function goToSlide(index) {
    if (!slides.length || !track) return;
    var gap = 16;
    var w = slides[0].getBoundingClientRect().width;
    track.style.transform = 'translateX(-' + (index * (w + gap)) + 'px)';
    if (dotsContainer) dotsContainer.querySelectorAll('.dot').forEach(function (d, i) { d.classList.toggle('active', i === index); });
}
function startSlides() { stopSlides(); slideTimer = setInterval(function () { currentSlide = (currentSlide + 1) % slides.length; goToSlide(currentSlide); }, 4500); }
function stopSlides() { if (slideTimer) clearInterval(slideTimer); }

if (slides.length && dotsContainer) {
    slides.forEach(function (_, idx) {
        var dot = document.createElement('span');
        dot.className = 'dot' + (idx === 0 ? ' active' : '');
        dot.addEventListener('click', function () { currentSlide = idx; goToSlide(idx); startSlides(); });
        dotsContainer.appendChild(dot);
    });
    startSlides();
    var ssc = document.querySelector('.slideshow-container');
    if (ssc) { ssc.addEventListener('mouseenter', stopSlides); ssc.addEventListener('mouseleave', startSlides); }
    window.addEventListener('resize', function () { goToSlide(currentSlide); });
}

/* ---------- Scroll effects: parallax, nav shadow, to-top, reveal, counters ---------- */
var ticking = false;
function onScroll() {
    var y = window.scrollY;
    var p1 = document.querySelector('.phone-1'), p2 = document.querySelector('.phone-2');
    if (p1) p1.style.transform = 'translateY(' + (y * 0.12) + 'px) rotate(-8deg)';
    if (p2) p2.style.transform = 'translateY(' + (y * -0.08) + 'px) rotate(8deg)';
    var nav = document.querySelector('.top-nav');
    if (nav) nav.classList.toggle('scrolled', y > 20);
    $('toTopBtn').classList.toggle('show', y > 600);
    ticking = false;
}
window.addEventListener('scroll', function () {
    if (!ticking) { requestAnimationFrame(onScroll); ticking = true; }
}, { passive: true });
$('toTopBtn').addEventListener('click', function () { window.scrollTo({ top: 0, behavior: 'smooth' }); });

function animateCount(el) {
    var target = parseInt(el.dataset.count, 10), suffix = el.dataset.suffix || '', start = null;
    function step(ts) {
        if (!start) start = ts;
        var p = Math.min((ts - start) / 1200, 1);
        el.textContent = Math.floor(target * (1 - Math.pow(1 - p, 3))) + suffix;
        if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
            if (!en.isIntersecting) return;
            en.target.classList.add('in-view');
            en.target.querySelectorAll('[data-count]').forEach(animateCount);
            io.unobserve(en.target);
        });
    }, { threshold: 0.15 });
    document.querySelectorAll('.reveal').forEach(function (el) { io.observe(el); });
} else {
    document.querySelectorAll('.reveal').forEach(function (el) { el.classList.add('in-view'); });
    document.querySelectorAll('[data-count]').forEach(animateCount);
}

/* ---------- Init ---------- */
renderStock();
renderCart();
loadStock();
onScroll();

/* ---------- Product search + filter ---------- */
var productSearch = $('productSearch');
var clearSearchBtn = $('clearSearch');
var noResults = $('noResults');
var activeFilter = 'all';

function applyProductFilter() {
    if (!productSearch) return;
    var q = productSearch.value.trim().toLowerCase();
    var qCompact = q.replace(/\s+/g, '');   // "iphone16" matches "iPhone 16"
    var shown = 0;

    document.querySelectorAll('.product-grid .product-card').forEach(function (card) {
        var chips = Array.prototype.map.call(card.querySelectorAll('.spec-chips span'), function (s) { return s.textContent; }).join(' ');
        var colors = Array.prototype.map.call(card.querySelectorAll('.swatch'), function (s) { return s.dataset.color || ''; }).join(' ');
        var haystack = ((card.dataset.name || '') + ' ' + chips + ' ' + colors).toLowerCase();

        var okFilter = activeFilter === 'all' || card.dataset.productId === activeFilter;
        var okSearch = !q || haystack.indexOf(q) > -1 || haystack.replace(/\s+/g, '').indexOf(qCompact) > -1;
        var show = okFilter && okSearch;

        card.style.display = show ? '' : 'none';
        if (show) { card.classList.add('in-view'); shown++; }
    });

    if (noResults) noResults.style.display = shown ? 'none' : 'block';
    if (clearSearchBtn) clearSearchBtn.style.display = q ? 'block' : 'none';
}

if (productSearch) {
    productSearch.addEventListener('input', applyProductFilter);
    clearSearchBtn.addEventListener('click', function () { productSearch.value = ''; applyProductFilter(); productSearch.focus(); });

    document.querySelectorAll('.filter-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
            activeFilter = btn.dataset.filter;
            document.querySelectorAll('.filter-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
            applyProductFilter();
        });
    });
}

(function loadLoggedInUser() {
    var pill = $('navUserPill');
    var emailEl = $('navUserEmail');
    if (!pill || !emailEl) return;

    fetch('/api/me')
        .then(function (res) {
            if (res.status === 401 && location.protocol.indexOf('http') === 0) {
                window.location.href = '/login';
                return null;
            }
            return res.ok ? res.json() : null;
        })
        .then(function (data) {
            if (data && data.ok && data.email) {
                emailEl.textContent = data.email;
                pill.style.display = 'inline-flex';
            }
        })
        .catch(function () {});
})();

(function initMusicToggle() {
    var music = $('bgMusic');
    var musicBtn = $('musicToggleBtn');
    if (!music || !musicBtn) return;

    function syncMusicButton(isPlaying) {
        musicBtn.textContent = isPlaying ? '🔊 Music: On' : '🔇 Music: Off';
        musicBtn.setAttribute('aria-pressed', isPlaying ? 'true' : 'false');
    }

    syncMusicButton(false);

    musicBtn.addEventListener('click', function () {
        if (music.paused) {
            var playPromise = music.play();
            if (playPromise && typeof playPromise.then === 'function') {
                playPromise.then(function () {
                    syncMusicButton(true);
                }).catch(function () {
                    syncMusicButton(false);
                });
            } else {
                syncMusicButton(true);
            }
        } else {
            music.pause();
            syncMusicButton(false);
        }
    });
})();