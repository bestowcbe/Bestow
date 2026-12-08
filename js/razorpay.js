/* ==========================================================================
   BESTOW - CHECKOUT AND RAZORPAY PAYMENTS

   How a payment works (nothing here can be changed from the browser):
   1. The browser sends only product ids, quantities and the customer's details.
   2. The server ("create-payment-order") works out every price, checks stock, coupon and points,
      creates the Razorpay order and returns the exact amount plus the Razorpay key id to use.
   3. Razorpay's secure window takes the payment (UPI, cards, net banking, wallets).
   4. The browser sends the payment signature to "verify-payment". The server checks it with the
      Razorpay key secret, marks the order paid, and e-mails the invoice. A Razorpay webhook does the
      same if the browser closes early, so a paid order is never lost.

   This file holds no secret. The key id comes from the server, so it always matches the key secret.
   ========================================================================== */
(function () {
    'use strict';

    var T = function (k, v) { return Bestow.t(k, v); };
    var TX = function (k, v) { return Bestow.tx(k, v); };
    var $ = function (id) { return document.getElementById(id); };

    var GATEWAY_URL = 'https://checkout.razorpay.com/v1/checkout.js';
    var LAST_KEY = 'bestow_last_order';          /* shown on the thank-you page (this tab only) */
    var PENDING_KEY = 'bestow_pending_payment';  /* paid, but the server has not confirmed yet */

    Bestow.define({
        'checkout.pin_invalid': 'Enter a valid 6 digit pincode',
        'checkout.fill': 'Please fill in all the required details',
        'checkout.name_invalid': 'Enter your full name',
        'checkout.email_invalid': 'Enter a valid email address',
        'checkout.phone_invalid': 'Enter a valid 10 digit mobile number',
        'checkout.opening': 'Opening secure payment',
        'checkout.confirming': 'Confirming your payment',
        'checkout.cancelled': 'Payment cancelled. Your cart is saved, so you can try again.',
        'checkout.failed': 'Payment failed: {reason}',
        'checkout.failed_generic': 'the payment could not be completed. Please try again or use another method',
        'checkout.error': 'Something went wrong. Please try again.',
        'checkout.price_changed': 'The total is now {total}. Please review it and press Pay again.',
        'checkout.gateway_load': 'Secure payment could not load. Check your internet connection and try again.',
        'checkout.coupon_enter': 'Enter a coupon code',
        'checkout.coupon_ok': 'Coupon {code} applied. You save {amount}.',
        'checkout.coupon_bad': 'This coupon cannot be used on your order',
        'checkout.coupon_dropped': 'Coupon {code} no longer applies to your order, so it was removed.',
        'checkout.points_label': 'Use {points} reward points and save {amount}',
        'checkout.address_added': 'Your saved address was added',
        'checkout.address_none': 'You have not saved an address yet. You can add one in My account.',
        'checkout.free': 'FREE',
        'checkout.ship_free': 'You have free shipping on this order.',
        'checkout.ship_more': 'Add {amount} more to get free shipping.',
        'checkout.personalised': 'Personalised',
        'checkout.desc': 'Order {num}',
        'checkout.late_ok': 'Your payment for order {num} is confirmed.',
        'success.title': 'Thank you! Your order is confirmed',
        'success.sub': 'A confirmation with your invoice is on its way to {email}.',
        'success.order': 'Order number',
        'success.amount': 'Amount paid',
        'success.eta': 'Estimated delivery',
        'success.payment': 'Payment ID',
        'success.invoice': 'Download invoice',
        'success.track': 'Track order',
        'success.shop': 'Continue shopping',
        'success.whatsapp': 'Message us on WhatsApp',
        'success.note': 'Personalised gifts are made to order. We will contact you if we need anything to finish your design.',
        'success.pending_title': 'Payment received. Confirming your order',
        'success.pending_sub': 'Your payment went through and we are confirming your order. You will get an email shortly. Please do not pay again. If you do not hear from us within an hour, message us with the payment ID below.',
        'success.pending_check': 'Check again',
        'success.pending_still': 'Still confirming. Please check again in a minute.',
        'success.lost_title': 'Looking for an order?',
        'success.lost_sub': 'Use your order number and email to see where your order is.',
        'success.wa_text': 'Hello Bestow, I placed order {num} for {amount}. Payment ID: {payment}.'
    }, 'checkout');

    /* ------------------------------------------------------------------ state and helpers */
    var S = {
        bound: false, busy: false, paid: false,
        coupon: null,        /* { code, discount } */
        usePoints: false,
        shown: null,         /* the totals currently on screen */
        override: null       /* server totals, used only when the server disagreed with the preview */
    };

    function r2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
    function num(v, d) { var n = Number(v); return isFinite(n) ? n : d; }
    function price(n) { return Utils.price(n); }
    function val(id) { var el = $(id); return el ? String(el.value || '').trim() : ''; }
    function show(id, on) { var el = $(id); if (el) el.style.display = on ? '' : 'none'; }
    function setText(id, t) { var el = $(id); if (el) el.textContent = t; }
    function loggedIn() { return !!(window.AppState && AppState.user); }
    function points() { var p = window.AppState && AppState.profile; return Math.max(0, Math.floor(num(p && p.loyalty_points, 0))); }
    function onCheckoutPage() { return !!(window.Router && Router.current && Router.current() && Router.current().name === 'checkout'); }
    function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
    function hasCustom(i) { var c = i && i.customization; return !!(c && ((c.fields && Object.keys(c.fields).length) || c.photo_path)); }

    function ssGet(k) { try { var v = sessionStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
    function ssSet(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } }

    function cartSignature(items) {
        return items.map(function (i) { return i.key + ':' + i.quantity + ':' + i.price; }).join('|');
    }

    /* ------------------------------------------------------------------ totals (same rules as the server) */
    function compute() {
        var st = Bestow.settings;
        var sub = Cart.totals().subtotal;
        var disc = S.coupon ? Math.min(r2(S.coupon.discount), sub) : 0;
        var cap = Math.max(0, Math.floor(((sub - disc) * num(st.loyalty_redeem_max_percent, 20)) / 100));
        var avail = loggedIn() ? Math.min(points(), cap) : 0;
        var pts = S.usePoints ? avail : 0;
        var after = r2(Math.max(sub - disc - pts, 0));
        var gc = $('giftWrapCheck');
        var gift = gc && gc.checked ? num(st.gift_wrap_fee, 49) : 0;
        var threshold = num(st.free_shipping_threshold, 999);
        var ship = (after >= threshold || after === 0) ? 0 : num(st.shipping_fee, 79);
        var gst = num(st.gst_percent, 18);
        var tax = r2(((after + gift) * gst) / 100);
        return {
            subtotal: sub, discount: disc, points: pts, pointsAvail: avail, gift: gift, shipping: ship,
            tax: tax, gst: gst, threshold: threshold, after: after, total: r2(after + gift + ship + tax)
        };
    }

    function lineHtml(i) {
        var detail = '';
        if (hasCustom(i)) {
            var f = i.customization.fields || {};
            var bits = Object.keys(f).filter(function (k) { return f[k]; }).map(function (k) { return k + ': ' + f[k]; });
            detail = '<span class="checkout-item-custom">' + Utils.esc(Utils.truncate(bits.length ? bits.join(', ') : T('checkout.personalised'), 80)) + '</span>';
        }
        return '<div class="checkout-item"><div class="checkout-item-img"><img src="' + Utils.esc(i.image || Utils.PLACEHOLDER) + '" alt="" loading="lazy">' +
            '<span class="checkout-item-qty">' + i.quantity + '</span></div>' +
            '<div><span class="checkout-item-name">' + Utils.esc(i.name) + '</span>' + detail + '</div>' +
            '<span class="checkout-item-price">' + price(i.price * i.quantity) + '</span></div>';
    }

    function renderTotals() {
        var t = compute();
        if (S.override) t = Object.assign(t, S.override);
        S.shown = t;
        setText('checkoutSubtotal', price(t.subtotal));
        show('checkoutDiscountRow', t.discount > 0); setText('checkoutDiscount', '-' + price(t.discount));
        show('checkoutPointsRow', t.points > 0); setText('checkoutPoints', '-' + price(t.points));
        show('checkoutGiftRow', t.gift > 0); setText('checkoutGift', price(t.gift));
        setText('checkoutShipping', t.shipping === 0 ? T('checkout.free') : price(t.shipping));
        setText('checkoutTaxLabel', String(t.gst));
        setText('checkoutTax', price(t.tax));
        setText('checkoutTotal', price(t.total));
        var note = $('checkoutShipNote');
        if (note) {
            if (t.shipping === 0) note.textContent = T('checkout.ship_free');
            else if (t.threshold > 0) note.textContent = T('checkout.ship_more', { amount: price(Math.max(t.threshold - t.after, 0)) });
            else note.textContent = '';
        }
    }

    function renderExtras() {
        var t = S.shown || compute();
        show('checkoutGuestNote', !loggedIn());
        var p = window.AppState && AppState.profile;
        show('savedAddressBtn', loggedIn() && !!(p && p.address_line1));
        var can = loggedIn() && t.pointsAvail > 0;
        show('pointsWrap', can);
        if (can) setText('pointsLabel', T('checkout.points_label', { points: t.pointsAvail, amount: price(t.pointsAvail) }));
        else { S.usePoints = false; var c = $('usePointsCheck'); if (c) c.checked = false; }
    }

    /* recompute everything after any change the customer makes */
    function refresh() { S.override = null; renderTotals(); renderExtras(); }

    function render() {
        var items = Cart.items();
        show('checkoutEmpty', !items.length);
        show('checkoutLayout', !!items.length);
        if (!items.length) return;
        $('checkoutItems').innerHTML = items.map(lineHtml).join('');
        refresh();
    }

    function prefill() {
        var p = window.AppState && AppState.profile;
        if (!p) return;
        [['checkoutName', p.full_name], ['checkoutEmail', p.email], ['checkoutPhone', p.phone]].forEach(function (x) {
            var el = $(x[0]); if (el && x[1] && !el.value) el.value = x[1];
        });
    }

    function useSavedAddress() {
        var p = window.AppState && AppState.profile;
        if (!p || !p.address_line1) { UI.toast(T('checkout.address_none'), 'info'); return; }
        [['checkoutAddress1', p.address_line1], ['checkoutAddress2', p.address_line2], ['checkoutCity', p.city],
         ['checkoutState', p.state], ['checkoutPincode', p.pincode]].forEach(function (x) { var el = $(x[0]); if (el) el.value = x[1] || ''; });
        UI.toast(T('checkout.address_added'), 'success', 2200);
    }

    /* ------------------------------------------------------------------ coupon */
    function couponStatus(msg, kind) {
        var el = $('couponStatus'); if (!el) return;
        el.textContent = msg || ''; el.className = 'coupon-status' + (kind ? ' ' + kind : '');
    }
    function couponUi(applied) {
        show('applyCouponBtn', !applied); show('removeCouponBtn', applied);
        var inp = $('couponCodeInput'); if (inp) inp.readOnly = !!applied;
    }
    async function applyCoupon() {
        var code = val('couponCodeInput').toUpperCase();
        if (!code) { couponStatus(T('checkout.coupon_enter'), 'bad'); return; }
        var btn = $('applyCouponBtn'); UI.setLoading(btn, true, '');
        var r = await API.coupons.validate(code, Cart.totals().subtotal);
        UI.setLoading(btn, false);
        var d = r && r.data;
        if (r.error || !d || !d.valid) {
            S.coupon = null; couponUi(false); couponStatus((d && d.message) || T('checkout.coupon_bad'), 'bad'); refresh(); return;
        }
        S.coupon = { code: d.code || code, discount: num(d.discount, 0) };
        $('couponCodeInput').value = S.coupon.code;
        couponUi(true); couponStatus(T('checkout.coupon_ok', { code: S.coupon.code, amount: price(S.coupon.discount) }), 'good'); refresh();
    }
    function removeCoupon(silent) {
        S.coupon = null; couponUi(false); couponStatus('', '');
        var inp = $('couponCodeInput'); if (inp) inp.value = '';
        refresh();
    }
    /* the cart changed: make sure the coupon still applies to the new subtotal */
    async function syncCoupon() {
        if (!S.coupon) return;
        var sub = Cart.totals().subtotal;
        if (!sub) { removeCoupon(true); return; }
        var r = await API.coupons.validate(S.coupon.code, sub);
        var d = r && r.data;
        if (r.error || !d || !d.valid) {
            var code = S.coupon.code; removeCoupon(true); UI.toast(T('checkout.coupon_dropped', { code: code }), 'warning', 5000);
        } else S.coupon.discount = num(d.discount, 0);
    }

    /* ------------------------------------------------------------------ form */
    var REQUIRED = ['checkoutName', 'checkoutPhone', 'checkoutEmail', 'checkoutAddress1', 'checkoutPincode', 'checkoutCity', 'checkoutState'];
    function mark(id, bad) {
        var el = $(id); if (!el) return;
        el.style.borderColor = bad ? 'var(--red)' : '';
        if (bad) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    }
    function readForm() {
        return {
            name: val('checkoutName'), phone: val('checkoutPhone'), email: val('checkoutEmail'),
            address_line1: val('checkoutAddress1'), address_line2: val('checkoutAddress2'),
            pincode: val('checkoutPincode'), city: val('checkoutCity'), state: val('checkoutState'), notes: val('checkoutNotes')
        };
    }
    /* returns the form values, or null after showing what is wrong */
    function validate() {
        REQUIRED.forEach(function (id) { mark(id, false); });
        var f = readForm(), bad = null, msg = '';
        function fail(id, m) { mark(id, true); if (!bad) { bad = id; msg = m; } }
        REQUIRED.forEach(function (id) {
            var key = { checkoutName: 'name', checkoutPhone: 'phone', checkoutEmail: 'email', checkoutAddress1: 'address_line1', checkoutPincode: 'pincode', checkoutCity: 'city', checkoutState: 'state' }[id];
            if (!f[key]) fail(id, T('checkout.fill'));
        });
        if (!bad) {
            if (f.name.length < 2) fail('checkoutName', T('checkout.name_invalid'));
            if (!Utils.isPhone(f.phone)) fail('checkoutPhone', T('checkout.phone_invalid'));
            if (!Utils.isEmail(f.email)) fail('checkoutEmail', T('checkout.email_invalid'));
            if (!Utils.isPincode(f.pincode)) fail('checkoutPincode', T('checkout.pin_invalid'));
        } else {
            /* highlight every empty required field, not just the first */
            REQUIRED.forEach(function (id) { if (!val(id)) mark(id, true); });
        }
        if (bad) { UI.toast(msg, 'warning'); var el = $(bad); if (el) el.focus(); return null; }
        return f;
    }

    /* ------------------------------------------------------------------ Razorpay window */
    var gatewayWait = null;
    function gatewayReady() { return typeof window.Razorpay === 'function'; }
    function ensureGateway() {
        if (gatewayReady()) return Promise.resolve(true);
        if (gatewayWait) return gatewayWait;
        gatewayWait = new Promise(function (resolve) {
            var waited = 0;
            /* the page already asks for the script; give it a moment before adding another request */
            var poll = setInterval(function () {
                waited += 100;
                if (gatewayReady()) { clearInterval(poll); resolve(true); }
                else if (waited >= 2000) {
                    clearInterval(poll);
                    var s = document.createElement('script');
                    s.src = GATEWAY_URL; s.async = true;
                    var finished = false;
                    var done = function (ok) {
                        if (finished) return; finished = true;
                        if (!ok && s.parentNode) s.parentNode.removeChild(s);
                        resolve(ok && gatewayReady());
                    };
                    s.onload = function () { done(true); };
                    s.onerror = function () { done(false); };
                    setTimeout(function () { done(gatewayReady()); }, 12000);
                    document.head.appendChild(s);
                }
            }, 100);
        }).then(function (ok) { if (!ok) gatewayWait = null; return ok; });
        return gatewayWait;
    }

    function release() {
        S.busy = false;
        UI.setLoading($('payNowBtn'), false);
    }

    function openGateway(d, f) {
        var logo = Bestow.branding && Bestow.branding.logo_colour;
        var digits = String(f.phone).replace(/\D/g, '').slice(-10);
        var opts = {
            key: d.key_id,
            order_id: d.razorpay_order_id,
            amount: d.amount,
            currency: d.currency || 'INR',
            name: (Bestow.branding && Bestow.branding.brand_name) || 'Bestow',
            description: T('checkout.desc', { num: d.order_number }),
            prefill: { name: f.name, email: f.email, contact: '+91' + digits },
            notes: { order_number: d.order_number },
            theme: { color: '#de2128' },
            modal: {
                confirm_close: true,
                ondismiss: function () {
                    if (S.paid) return;
                    release();
                    UI.toast(T('checkout.cancelled'), 'info', 5000);
                }
            },
            handler: function (resp) { onPaid(d, f, resp); }
        };
        if (/^https:\/\//i.test(logo || '')) opts.image = logo;
        var rz = new window.Razorpay(opts);
        rz.on('payment.failed', function (resp) {
            var e = resp && resp.error;
            UI.toast(T('checkout.failed', { reason: (e && (e.description || e.reason)) || T('checkout.failed_generic') }), 'error', 8000);
        });
        rz.open();
    }

    /* ------------------------------------------------------------------ paying */
    async function onSubmit(ev) {
        ev.preventDefault();
        if (S.busy) return;
        var f = validate();
        if (!f) return;
        if (!Cart.items().length) { render(); return; }

        S.busy = true; S.paid = false;
        UI.setLoading($('payNowBtn'), true, T('checkout.opening'));
        var opened = false;
        try {
            /* make sure prices and stock in the cart are current before we ask the server */
            var before = cartSignature(Cart.items());
            await Cart.sync();
            var items = Cart.items();
            if (!items.length || cartSignature(items) !== before) { await syncCoupon(); render(); return; }

            var gateway = ensureGateway();
            var t = S.shown || compute();
            var res = await API.fn('create-payment-order', {
                items: items.map(function (i) { return { product_id: i.product_id, quantity: i.quantity, customization: hasCustom(i) ? i.customization : undefined }; }),
                customer: { name: f.name, email: f.email, phone: f.phone },
                shipping_address: { address_line1: f.address_line1, address_line2: f.address_line2, city: f.city, state: f.state, pincode: f.pincode },
                coupon_code: S.coupon ? S.coupon.code : '',
                points_to_use: t.points,
                gift_wrap: !!($('giftWrapCheck') && $('giftWrapCheck').checked),
                gift_message: $('giftWrapCheck') && $('giftWrapCheck').checked ? val('giftMessage') : '',
                notes: f.notes
            });
            var d = res.data;
            if (res.error || !d || !d.ok || !d.razorpay_order_id || !d.key_id) {
                UI.toast((res.error && res.error.message) || (d && d.message) || T('checkout.error'), 'error', 7000);
                return;
            }
            if (!(await gateway)) { UI.toast(T('checkout.gateway_load'), 'error', 7000); return; }

            /* the server is the authority: if its total differs from the preview, show it and stop */
            var serverTotal = r2(d.amount / 100);
            if (Math.abs(serverTotal - t.total) > 0.009) {
                var b = d.breakdown || {};
                S.override = { subtotal: num(b.subtotal, t.subtotal), discount: num(b.discount, 0), points: num(b.points_used, 0), gift: num(b.gift_fee, 0), shipping: num(b.shipping, 0), tax: num(b.tax, 0), total: serverTotal };
                renderTotals(); renderExtras();
                UI.toast(T('checkout.price_changed', { total: price(serverTotal) }), 'warning', 8000);
                return;
            }
            openGateway(d, f);
            opened = true;   /* the button stays busy until the payment window finishes */
        } catch (e) {
            console.error('[Checkout]', e && e.message ? e.message : e);
            UI.toast(T('checkout.error'), 'error');
        } finally {
            if (!opened) release();
        }
    }

    async function verifyPayment(pay) {
        var waits = [0, 1500, 4000], last = '';
        for (var i = 0; i < waits.length; i++) {
            if (waits[i]) await sleep(waits[i]);
            var r = await API.fn('verify-payment', pay);
            if (!r.error && r.data && r.data.ok) return { ok: true, data: r.data };
            last = (r.error && r.error.message) || (r.data && r.data.message) || '';
            if (/signature could not be verified|missing payment/i.test(last)) break;   /* retrying cannot fix these */
        }
        return { ok: false, message: last };
    }

    function etaText() {
        var days = num(Bestow.settings.estimated_days_max, 7);
        return Utils.date(new Date(Date.now() + days * 86400000));
    }

    /* the server confirmed the payment */
    function confirmed(rec, data) {
        Utils.storage.remove(PENDING_KEY);
        var sum = {
            order_id: (data && data.order_id) || rec.order_id,
            order_number: (data && data.order_number) || rec.order_number,
            invoice_number: (data && data.invoice_number) || '',
            email: rec.email, total: rec.total, payment_id: rec.payment_id, eta: rec.eta || etaText()
        };
        ssSet(LAST_KEY, sum);
        return sum;
    }

    function afterPurchase(sum) {
        Cart.clear(); S.coupon = null; S.usePoints = false; couponUi(false); couponStatus('', '');
        if (typeof window.gtag === 'function') {
            try { window.gtag('event', 'purchase', { transaction_id: sum.order_number, value: sum.total, currency: 'INR' }); } catch (e) { /* analytics must never break checkout */ }
        }
        /* points earned and spent: refresh the balance shown in the header */
        if (loggedIn()) {
            API.profile.get(AppState.user.id).then(function (r) {
                if (r.data) {
                    AppState.profile = Object.assign(AppState.profile || {}, r.data);
                    document.querySelectorAll('.js-points-badge').forEach(function (b) { b.textContent = r.data.loyalty_points || 0; });
                }
            });
        }
    }

    async function onPaid(d, f, resp) {
        S.paid = true;
        var pay = {
            razorpay_order_id: (resp && resp.razorpay_order_id) || d.razorpay_order_id,
            razorpay_payment_id: resp && resp.razorpay_payment_id,
            razorpay_signature: resp && resp.razorpay_signature
        };
        var rec = {
            order_id: d.order_id, order_number: d.order_number, email: f.email, total: r2(d.amount / 100),
            payment_id: pay.razorpay_payment_id, eta: etaText(), pay: pay, at: Date.now()
        };
        /* kept until the server confirms, so a closed tab or a dropped connection cannot lose it */
        Utils.storage.set(PENDING_KEY, rec);
        UI.setLoading($('payNowBtn'), true, T('checkout.confirming'));

        var r = await verifyPayment(pay);
        release();
        if (r.ok) {
            var sum = confirmed(rec, r.data);
            afterPurchase(sum);
            Router.go('order-success', sum.order_number);
        } else {
            /* money was taken. The webhook will still confirm the order, so do not ask the customer to pay again */
            console.warn('[Checkout] payment taken, confirmation pending:', r.message);
            afterPurchase({ order_number: rec.order_number, total: rec.total });
            Router.go('order-success', rec.order_number, { pending: '1' });
        }
    }

    /* a payment was taken earlier but never confirmed (browser closed, offline): try again quietly */
    async function bootRetry() {
        var rec = Utils.storage.get(PENDING_KEY, null);
        if (!rec || !rec.pay || !rec.order_number) return;
        if (Date.now() - num(rec.at, 0) > 7 * 86400000) { Utils.storage.remove(PENDING_KEY); return; }
        var r = await verifyPayment(rec.pay);
        if (r.ok) {
            confirmed(rec, r.data);
            UI.toast(T('checkout.late_ok', { num: rec.order_number }), 'success', 7000);
            var here = window.Router && Router.current && Router.current();
            if (here && here.name === 'order-success') loadSuccess({ param: rec.order_number, query: {} });
        }
    }

    /* ------------------------------------------------------------------ thank-you page */
    function gridCell(labelKey, value) {
        return '<div><small class="text-muted">' + TX(labelKey) + '</small><br><strong>' + Utils.esc(value) + '</strong></div>';
    }

    function renderConfirmed(box, s) {
        box.innerHTML =
            '<div class="success-badge">' + UI.icon('check') + '</div>' +
            '<h1>' + TX('success.title') + '</h1>' +
            '<p class="success-sub">' + TX('success.sub', { email: s.email || '' }) + '</p>' +
            '<div class="success-grid">' +
                gridCell('success.order', s.order_number) +
                gridCell('success.amount', price(s.total)) +
                gridCell('success.eta', s.eta || etaText()) +
                (s.payment_id ? gridCell('success.payment', s.payment_id) : '') +
            '</div>' +
            '<div class="success-actions">' +
                (loggedIn() && s.order_id ? '<button type="button" class="btn btn-primary" data-success="invoice">' + UI.icon('file-text') + ' ' + TX('success.invoice') + '</button>' : '') +
                '<button type="button" class="btn ' + (loggedIn() && s.order_id ? 'btn-outline' : 'btn-primary') + '" data-success="track">' + UI.icon('truck') + ' ' + TX('success.track') + '</button>' +
                '<button type="button" class="btn btn-outline" data-success="whatsapp">' + UI.icon('message-circle') + ' ' + TX('success.whatsapp') + '</button>' +
                '<button type="button" class="btn btn-ghost" data-success="shop">' + TX('success.shop') + '</button>' +
            '</div>' +
            '<p class="success-note">' + TX('success.note') + '</p>';
        box._sum = s;
        refreshIcons();
    }

    function renderPending(box, rec) {
        box.innerHTML =
            '<div class="success-badge">' + UI.icon('clock') + '</div>' +
            '<h1>' + TX('success.pending_title') + '</h1>' +
            '<p class="success-sub">' + TX('success.pending_sub') + '</p>' +
            '<div class="success-grid">' +
                gridCell('success.order', rec.order_number) +
                gridCell('success.amount', price(rec.total)) +
                gridCell('success.payment', rec.payment_id || '-') +
            '</div>' +
            '<div class="success-actions">' +
                '<button type="button" class="btn btn-primary" data-success="recheck">' + UI.icon('refresh-cw') + ' ' + TX('success.pending_check') + '</button>' +
                '<button type="button" class="btn btn-outline" data-success="whatsapp">' + UI.icon('message-circle') + ' ' + TX('success.whatsapp') + '</button>' +
            '</div>';
        box._sum = rec;
        refreshIcons();
    }

    function renderLost(box, number) {
        box.innerHTML =
            '<div class="success-badge">' + UI.icon('search') + '</div>' +
            '<h1>' + TX('success.lost_title') + '</h1>' +
            '<p class="success-sub">' + TX('success.lost_sub') + '</p>' +
            '<div class="success-actions">' +
                '<button type="button" class="btn btn-primary" data-success="track">' + UI.icon('truck') + ' ' + TX('success.track') + '</button>' +
                '<button type="button" class="btn btn-ghost" data-success="shop">' + TX('success.shop') + '</button>' +
            '</div>';
        box._sum = { order_number: number || '' };
        refreshIcons();
    }

    function loadSuccess(ctx) {
        var box = $('successContent');
        if (!box) return;
        var number = ctx && ctx.param ? String(ctx.param) : '';
        var pending = Utils.storage.get(PENDING_KEY, null);
        var last = ssGet(LAST_KEY);
        if (pending && pending.order_number && (!number || pending.order_number === number)) { renderPending(box, pending); return; }
        if (last && last.order_number && (!number || last.order_number === number)) { renderConfirmed(box, last); return; }
        renderLost(box, number);
    }

    async function recheck(box, btn) {
        var rec = box._sum;
        if (!rec || !rec.pay) return;
        UI.setLoading(btn, true, '');
        var r = await verifyPayment(rec.pay);
        UI.setLoading(btn, false);
        if (r.ok) { var sum = confirmed(rec, r.data); renderConfirmed(box, sum); UI.toast(T('checkout.late_ok', { num: sum.order_number }), 'success', 6000); }
        else UI.toast(T('success.pending_still'), 'info', 5000);
    }

    function onSuccessClick(e) {
        var b = e.target.closest('[data-success]');
        if (!b) return;
        var box = $('successContent'), s = (box && box._sum) || {}, a = b.getAttribute('data-success');
        if (a === 'shop') Router.go('shop');
        else if (a === 'track') Router.go('track-order', s.order_number || '', s.email ? { email: s.email } : undefined);
        else if (a === 'invoice') Orders.downloadInvoice({ id: s.order_id }, b);
        else if (a === 'recheck') recheck(box, b);
        else if (a === 'whatsapp') {
            var wa = String(Bestow.settings.whatsapp || '916382052530').replace(/\D/g, '');
            var text = T('success.wa_text', { num: s.order_number || '', amount: price(s.total), payment: s.payment_id || '-' });
            window.open('https://wa.me/' + wa + '?text=' + encodeURIComponent(text), '_blank', 'noopener');
        }
    }

    /* ------------------------------------------------------------------ public */
    var cartTimer = null;
    function onCartChange() {
        if (!onCheckoutPage()) return;
        clearTimeout(cartTimer);
        cartTimer = setTimeout(async function () { await syncCoupon(); render(); }, 60);
    }

    var Checkout = {
        /* called once when the page starts */
        bind: function () {
            if (S.bound) return;
            var form = $('checkoutForm');
            if (!form) return;
            S.bound = true;
            form.addEventListener('submit', onSubmit);
            form.addEventListener('input', function (e) { if (e.target && e.target.id && REQUIRED.indexOf(e.target.id) > -1) mark(e.target.id, false); });
            $('giftWrapCheck').addEventListener('change', function () { show('giftMessageWrap', this.checked); refresh(); });
            $('usePointsCheck').addEventListener('change', function () { S.usePoints = this.checked; refresh(); });
            $('applyCouponBtn').addEventListener('click', applyCoupon);
            $('removeCouponBtn').addEventListener('click', function () { removeCoupon(); });
            $('couponCodeInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); applyCoupon(); } });
            $('savedAddressBtn').addEventListener('click', useSavedAddress);
            var success = $('successContent'); if (success) success.addEventListener('click', onSuccessClick);
            document.addEventListener('cart:change', onCartChange);
            bootRetry();
        },

        /* called every time the checkout page opens or the sign-in state changes */
        load: async function () {
            Checkout.bind();
            prefill();
            render();
            if (!Cart.items().length) return;
            await Cart.sync();
            await syncCoupon();
            render();
        },

        loadSuccess: loadSuccess
    };
    window.Checkout = Checkout;
})();
