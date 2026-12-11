import os
import re
import json
import socket
import sqlite3
from datetime import datetime, timedelta

from flask import (
    Flask, render_template, request, jsonify, redirect,
    url_for, send_from_directory, abort, session,
)
from werkzeug.security import generate_password_hash, check_password_hash
from werkzeug.utils import secure_filename

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
TEMPLATES_DIR = os.path.join(BASE_DIR, "templates")
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads")
DB_PATH = os.path.join(BASE_DIR, "website.db")

# True  = /admin opens only on the laptop running the server (safer).
# False = /admin also opens from your phone on the same Wi-Fi.
ADMIN_LOCAL_ONLY = True

app = Flask(__name__, template_folder=TEMPLATES_DIR, static_folder=STATIC_DIR)
app.config["MAX_CONTENT_LENGTH"] = 6 * 1024 * 1024  # 6MB per request
app.secret_key = os.environ.get("BANANA_SECRET_KEY", "banana-store-secret-key-2026")
app.permanent_session_lifetime = timedelta(days=7)

os.makedirs(UPLOAD_DIR, exist_ok=True)

# ----------------------------------------------------------------------
# Catalog (server is the source of truth for prices, never the browser)
# The key (e.g. "3499") must match the price used in index.html and script.js.
# ----------------------------------------------------------------------
CATALOG = {
    "13999": {"name": "iPhone 16", "price": 13999, "stock_key": "iphone16"},
    "16999": {"name": "iPhone 16 Pro 256GB", "price": 16999, "stock_key": "iphone16"},
    "12999": {"name": "iPhone 15", "price": 12999, "stock_key": "iphone15"},
    "14999": {"name": "iPhone 15 Plus", "price": 14999, "stock_key": "iphone15"},
    "3499": {"name": "Retro Classic-iPhone", "price": 3499, "stock_key": "retro"},
    "17999": {"name": "AirPods Max", "price": 17999, "stock_key": "airpodsmax"},
}
STARTING_STOCK = {"iphone16": 5, "iphone15": 3, "retro": 4, "airpodsmax": 5}
WARRANTY_PRICE = 999
VOUCHERS = {
    "BANANA1000": ("flat", 1000),
    "BANANAYELLOW": ("percent", 10),
}
PAYMENTS = {"gcash", "maya", "bdo", "bpi", "unionbank", "metrobank", "card", "cod"}
NEEDS_RECEIPT = {"gcash", "maya", "bdo", "bpi", "unionbank", "metrobank"}
# "Cancelled" is allowed, so cancelling an order puts the units back in stock.
STATUSES = ["Pending", "Shipped", "Out for Delivery", "Completed", "Cancelled"]
ALLOWED_EXT = {"png", "jpg", "jpeg", "webp", "pdf"}


# ----------------------------------------------------------------------
# Database
# ----------------------------------------------------------------------
def get_db_connection():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    """Self-healing: creates website.db and the tables on any machine."""
    conn = get_db_connection()
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS products (
            stock_key TEXT PRIMARY KEY,
            stock     INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS orders (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            code           TEXT,
            customer_name  TEXT NOT NULL,
            phone          TEXT NOT NULL,
            email          TEXT,
            branch         TEXT NOT NULL,
            payment_method TEXT NOT NULL,
            receipt_file   TEXT,
            notes          TEXT,
            warranty       INTEGER NOT NULL DEFAULT 0,
            voucher        TEXT,
            subtotal       INTEGER NOT NULL,
            warranty_fee   INTEGER NOT NULL DEFAULT 0,
            discount       INTEGER NOT NULL DEFAULT 0,
            total          INTEGER NOT NULL,
            status         TEXT NOT NULL DEFAULT 'Pending',
            created_at     TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS order_items (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
            model_val  TEXT NOT NULL,
            model_name TEXT NOT NULL,
            color      TEXT,
            unit_price INTEGER NOT NULL,
            qty        INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS subscribers (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            email      TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS users (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            email         TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            is_active     INTEGER NOT NULL DEFAULT 1,
            login_count   INTEGER NOT NULL DEFAULT 1,
            last_ip       TEXT,
            created_at    TEXT NOT NULL,
            last_login_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS login_history (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            email      TEXT NOT NULL,
            ip_address TEXT,
            user_agent TEXT,
            action     TEXT NOT NULL DEFAULT 'login',
            created_at TEXT NOT NULL
        );
        """
    )
    # New products added to STARTING_STOCK get their stock row on the next start.
    for key, qty in STARTING_STOCK.items():
        conn.execute(
            "INSERT OR IGNORE INTO products (stock_key, stock) VALUES (?, ?)",
            (key, qty),
        )
    conn.commit()
    conn.close()


def read_stock(conn):
    rows = conn.execute("SELECT stock_key, stock FROM products").fetchall()
    return {r["stock_key"]: r["stock"] for r in rows}


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# ----------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------
def get_network_ips():
    """Discover local network IPv4 addresses for LAN / mobile testing."""
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        active_ip = s.getsockname()[0]
        s.close()
        if active_ip and not active_ip.startswith("127."):
            ips.append(active_ip)
    except Exception:
        pass

    try:
        hostname = socket.gethostname()
        for ip in socket.gethostbyname_ex(hostname)[2]:
            if not ip.startswith("127.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass

    real_ips = [ip for ip in ips if not ip.startswith("192.168.56.")]
    return real_ips if real_ips else (ips if ips else ["127.0.0.1"])


def peso(n):
    return "₱{:,}".format(int(n))


app.jinja_env.filters["peso"] = peso

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
PHONE_RE = re.compile(r"^(09\d{9}|\+639\d{9})$")


def money_breakdown(items, warranty, voucher):
    subtotal = sum(CATALOG[i["model"]]["price"] * i["qty"] for i in items)
    total_qty = sum(i["qty"] for i in items)
    warranty_fee = WARRANTY_PRICE * total_qty if warranty else 0
    discount = 0
    code = (voucher or "").strip().upper()
    if code in VOUCHERS:
        kind, val = VOUCHERS[code]
        discount = min(val, subtotal) if kind == "flat" else subtotal * val // 100
    else:
        code = ""
    return subtotal, warranty_fee, discount, code


# ----------------------------------------------------------------------
# Public & Authentication routes
# ----------------------------------------------------------------------
@app.route("/")
def home():
    if "user_email" not in session:
        return redirect(url_for("login_page"))
    return send_from_directory(BASE_DIR, "index.html")


@app.route("/index.html")
def index_redirect():
    return redirect(url_for("home"))


@app.route("/login")
def login_page():
    if "user_email" in session:
        return redirect(url_for("home"))
    return send_from_directory(BASE_DIR, "login.html")


@app.route("/login.html")
def login_html_redirect():
    return redirect(url_for("login_page"))


@app.route("/api/login", methods=["POST"])
def api_login():
    data = request.get_json(silent=True) or {}
    email = str(data.get("email", "")).strip().lower()
    password = str(data.get("password", ""))
    remember = bool(data.get("remember", False))

    if not EMAIL_RE.match(email) or not email.endswith("@gmail.com") or len(email) > 120:
        return jsonify(ok=False, field="email", message="❌ Please enter a valid @gmail.com address."), 400
    if len(password.strip()) < 6:
        return jsonify(ok=False, field="password", message="❌ Password must be at least 6 characters!"), 400

    ip_addr = request.remote_addr or ""
    ua = (request.headers.get("User-Agent") or "")[:200]
    now = now_str()

    conn = get_db_connection()
    try:
        user = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
        if user:
            conn.execute(
                """UPDATE users
                   SET is_active = 1, login_count = login_count + 1,
                       last_ip = ?, last_login_at = ?
                   WHERE id = ?""",
                (ip_addr, now, user["id"]),
            )
        else:
            conn.execute(
                """INSERT INTO users
                   (email, password_hash, is_active, login_count, last_ip, created_at, last_login_at)
                   VALUES (?, ?, 1, 1, ?, ?, ?)""",
                (email, generate_password_hash(password), ip_addr, now, now),
            )

        conn.execute(
            """INSERT INTO login_history (email, ip_address, user_agent, action, created_at)
               VALUES (?, ?, ?, 'login', ?)""",
            (email, ip_addr, ua, now),
        )
        conn.commit()
    except sqlite3.Error:
        conn.rollback()
        return jsonify(ok=False, message="Database error. Please try again."), 500
    finally:
        conn.close()

    session["user_email"] = email
    session.permanent = remember
    return jsonify(ok=True, email=email, redirect=url_for("home"))


@app.route("/logout", methods=["GET", "POST"])
def logout():
    email = session.get("user_email")
    if email:
        ip_addr = request.remote_addr or ""
        ua = (request.headers.get("User-Agent") or "")[:200]
        now = now_str()
        conn = get_db_connection()
        try:
            conn.execute("UPDATE users SET is_active = 0 WHERE email = ?", (email,))
            conn.execute(
                """INSERT INTO login_history (email, ip_address, user_agent, action, created_at)
                   VALUES (?, ?, ?, 'logout', ?)""",
                (email, ip_addr, ua, now),
            )
            conn.commit()
        finally:
            conn.close()
    session.clear()
    if request.method == "POST" and request.is_json:
        return jsonify(ok=True, redirect=url_for("login_page"))
    return redirect(url_for("login_page"))


@app.route("/api/me")
def api_me():
    email = session.get("user_email")
    if not email:
        return jsonify(ok=False, logged_in=False), 401
    return jsonify(ok=True, logged_in=True, email=email)


@app.route("/api/stock")
def api_stock():
    conn = get_db_connection()
    stock = read_stock(conn)
    conn.close()
    return jsonify(stock)


@app.route("/api/voucher", methods=["POST"])
def api_voucher():
    data = request.get_json(silent=True) or {}
    code = str(data.get("code", "")).strip().upper()
    if code in VOUCHERS:
        kind, val = VOUCHERS[code]
        return jsonify(ok=True, code=code, kind=kind, value=val)
    return jsonify(ok=False, message="Invalid voucher code."), 404


@app.route("/submit", methods=["POST"])
def submit():
    f = request.form
    errors = {}

    # --- items ---------------------------------------------------------
    try:
        raw_items = json.loads(f.get("items", "[]"))
        items = []
        for it in raw_items:
            model = str(it.get("model"))
            qty = int(it.get("qty"))
            color = str(it.get("color", ""))[:20]
            if model not in CATALOG or qty < 1 or qty > 10:
                raise ValueError
            items.append({"model": model, "qty": qty, "color": color})
    except (ValueError, TypeError, AttributeError):
        items = []
    if not items:
        return jsonify(ok=False, message="Your order is empty."), 400

    # --- fields --------------------------------------------------------
    name = f.get("full_name", "").strip()
    phone = re.sub(r"[\s-]", "", f.get("phone", ""))
    email = f.get("email", "").strip()
    branch = f.get("branch", "").strip()
    payment = f.get("payment_method", "").strip()
    notes = f.get("notes", "").strip()[:300]
    warranty = f.get("warranty") == "on"
    terms = f.get("terms") == "on"

    if len(name) < 2 or len(name) > 80:
        errors["fullName"] = "Please enter your full name."
    if not PHONE_RE.match(phone):
        errors["phoneInput"] = "Use a PH mobile number (09XXXXXXXXX)."
    if email and not EMAIL_RE.match(email):
        errors["emailInput"] = "That email doesn't look right."
    if len(branch) < 2 or len(branch) > 80:
        errors["branchInput"] = "Pick or type a branch / delivery area."
    if payment not in PAYMENTS:
        errors["paymentMethod"] = "Choose a payment method."
    if not terms:
        errors["termsCheck"] = "You need to agree to the terms."

    # --- receipt -------------------------------------------------------
    receipt = request.files.get("receipt")
    saved_name = None
    if payment in NEEDS_RECEIPT:
        if not receipt or not receipt.filename:
            errors["paymentReceipt"] = "Please upload your proof of payment."
        else:
            ext = receipt.filename.rsplit(".", 1)[-1].lower() if "." in receipt.filename else ""
            if ext not in ALLOWED_EXT:
                errors["paymentReceipt"] = "Only PNG, JPG, WEBP or PDF files."

    if errors:
        return jsonify(ok=False, errors=errors, message="Please fix the highlighted fields."), 400

    # --- totals (computed on the server) -------------------------------
    subtotal, warranty_fee, discount, voucher = money_breakdown(
        items, warranty, f.get("voucher", "")
    )
    total = subtotal + warranty_fee - discount

    # --- stock check + insert in ONE transaction -----------------------
    need = {}
    for it in items:
        key = CATALOG[it["model"]]["stock_key"]
        need[key] = need.get(key, 0) + it["qty"]

    conn = get_db_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        for key, qty in need.items():
            cur = conn.execute(
                "UPDATE products SET stock = stock - ? WHERE stock_key = ? AND stock >= ?",
                (qty, key, qty),
            )
            if cur.rowcount == 0:
                conn.rollback()
                stock = read_stock(conn)
                return jsonify(
                    ok=False,
                    message="Not enough stock left for that order.",
                    stock=stock,
                ), 409

        if receipt and receipt.filename and payment in NEEDS_RECEIPT:
            stamp = datetime.now().strftime("%Y%m%d%H%M%S")
            saved_name = "{}_{}".format(stamp, secure_filename(receipt.filename))
            receipt.save(os.path.join(UPLOAD_DIR, saved_name))

        cur = conn.execute(
            """INSERT INTO orders
               (customer_name, phone, email, branch, payment_method, receipt_file,
                notes, warranty, voucher, subtotal, warranty_fee, discount, total, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (name, phone, email, branch, payment, saved_name, notes,
             1 if warranty else 0, voucher, subtotal, warranty_fee, discount,
             total, now_str()),
        )
        order_id = cur.lastrowid
        code = "BNA-{}-{:04d}".format(datetime.now().strftime("%y%m%d"), order_id)
        conn.execute("UPDATE orders SET code = ? WHERE id = ?", (code, order_id))
        for it in items:
            c = CATALOG[it["model"]]
            conn.execute(
                """INSERT INTO order_items
                   (order_id, model_val, model_name, color, unit_price, qty)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (order_id, it["model"], c["name"], it["color"], c["price"], it["qty"]),
            )
        conn.commit()
        stock = read_stock(conn)
    except sqlite3.Error:
        conn.rollback()
        return jsonify(ok=False, message="Database error. Please try again."), 500
    finally:
        conn.close()

    return jsonify(ok=True, code=code, total=total, stock=stock)


@app.route("/subscribe", methods=["POST"])
def subscribe():
    data = request.get_json(silent=True) or {}
    email = str(data.get("email", "")).strip().lower()
    if not EMAIL_RE.match(email) or len(email) > 120:
        return jsonify(ok=False, message="Please enter a valid email."), 400
    conn = get_db_connection()
    try:
        conn.execute(
            "INSERT INTO subscribers (email, created_at) VALUES (?, ?)", (email, now_str())
        )
        conn.commit()
        msg = "Salamat! We'll notify {} about new drops.".format(email)
    except sqlite3.IntegrityError:
        msg = "You're already on the VIP list. Salamat!"
    finally:
        conn.close()
    return jsonify(ok=True, message=msg)


@app.errorhandler(413)
def too_large(_e):
    return jsonify(ok=False, message="File is too big (max 5MB)."), 413


# ----------------------------------------------------------------------
# Admin dashboard (laptop view)
# ----------------------------------------------------------------------
def admin_guard():
    if ADMIN_LOCAL_ONLY and request.remote_addr not in ("127.0.0.1", "::1"):
        abort(403)


@app.route("/admin")
def admin():
    admin_guard()
    conn = get_db_connection()
    orders = conn.execute("SELECT * FROM orders ORDER BY id DESC").fetchall()
    items = conn.execute("SELECT * FROM order_items").fetchall()
    by_order = {}
    for it in items:
        by_order.setdefault(it["order_id"], []).append(it)
    stock = read_stock(conn)
    subs = conn.execute("SELECT COUNT(*) AS n FROM subscribers").fetchone()["n"]
    accounts = conn.execute(
        "SELECT id, email, is_active, last_login_at "
        "FROM users WHERE is_active = 1 ORDER BY last_login_at DESC"
    ).fetchall()
    total_accounts = conn.execute("SELECT COUNT(*) AS n FROM users").fetchone()["n"]
    login_history = conn.execute(
        "SELECT id, email, ip_address, action, created_at "
        "FROM login_history ORDER BY id DESC LIMIT 30"
    ).fetchall()
    conn.close()

    live = [o for o in orders if o["status"] != "Cancelled"]
    stats = {
        "orders": len(orders),
        "revenue": sum(o["total"] for o in live),
        "pending": sum(1 for o in orders if o["status"] == "Pending"),
        "subs": subs,
        "active_accounts": len(accounts),
        "total_accounts": total_accounts,
    }
    return render_template(
        "admin.html", orders=orders, by_order=by_order, stock=stock,
        stats=stats, statuses=STATUSES, accounts=accounts,
        login_history=login_history,
    )


@app.route("/admin/order/<int:order_id>/status", methods=["POST"])
def admin_status(order_id):
    admin_guard()
    new = request.form.get("status", "")
    if new not in STATUSES:
        abort(400)
    conn = get_db_connection()
    row = conn.execute("SELECT status FROM orders WHERE id = ?", (order_id,)).fetchone()
    if row:
        # A cancelled order is final: its units already went back on the shelf,
        # so un-cancelling it would let the same stock be counted twice.
        if row["status"] == "Cancelled" and new != "Cancelled":
            conn.close()
            return redirect(url_for("admin"))

        # Cancelling puts the units back on the shelf.
        if new == "Cancelled" and row["status"] != "Cancelled":
            for it in conn.execute(
                "SELECT model_val, qty FROM order_items WHERE order_id = ?", (order_id,)
            ).fetchall():
                key = CATALOG[it["model_val"]]["stock_key"]
                conn.execute(
                    "UPDATE products SET stock = stock + ? WHERE stock_key = ?",
                    (it["qty"], key),
                )
        conn.execute("UPDATE orders SET status = ? WHERE id = ?", (new, order_id))
        conn.commit()
    conn.close()
    return redirect(url_for("admin"))


@app.route("/admin/restock", methods=["POST"])
def admin_restock():
    admin_guard()
    key = request.form.get("stock_key", "")
    try:
        amount = int(request.form.get("amount", "0"))
    except ValueError:
        abort(400)
    if key not in STARTING_STOCK or amount < 1 or amount > 100:
        abort(400)
    conn = get_db_connection()
    conn.execute("UPDATE products SET stock = stock + ? WHERE stock_key = ?", (amount, key))
    conn.commit()
    conn.close()
    return redirect(url_for("admin"))


@app.route("/uploads/<path:filename>")
def serve_upload(filename):
    admin_guard()
    return send_from_directory(UPLOAD_DIR, filename)


# ----------------------------------------------------------------------
# Fallback routes for direct asset paths in CSS (e.g. url("Images/..."))
# ----------------------------------------------------------------------
@app.route("/Images/<path:filename>")
def serve_images(filename):
    return send_from_directory(os.path.join(STATIC_DIR, "Images"), filename)


@app.route("/Videos/<path:filename>")
def serve_videos(filename):
    return send_from_directory(os.path.join(STATIC_DIR, "Videos"), filename)


@app.route("/pdf/<path:filename>")
def serve_pdf(filename):
    return send_from_directory(os.path.join(STATIC_DIR, "pdf"), filename)


@app.route("/cursor/<path:filename>")
def serve_cursor(filename):
    return send_from_directory(os.path.join(STATIC_DIR, "cursor"), filename)


@app.route("/login.css")
def serve_login_css():
    return send_from_directory(STATIC_DIR, "login.css")


@app.route("/login.js")
def serve_login_js():
    return send_from_directory(STATIC_DIR, "login.js")


# Runs on import too, so the database exists before the first request.
init_db()

if __name__ == "__main__":
    ips = get_network_ips()
    primary_ip = ips[0]
    port = 5000

    print("=" * 68)
    print(" 🍌  Banana Store Web Server is RUNNING!")
    print("=" * 68)
    print(f" 💻 On your computer browser:     http://127.0.0.1:{port}/")
    print(f" 📱 On your Mobile Phone / LAN:   http://{primary_ip}:{port}/")
    print(f" 🔐 Login Page:                   http://{primary_ip}:{port}/login")
    print(f" 📋 Orders & Accounts Dashboard:  http://127.0.0.1:{port}/admin")
    if len(ips) > 1:
        for extra in ips[1:]:
            print(f"    (Alternate IP: http://{extra}:{port}/)")
    print("=" * 68 + "\n")

    # debug=True on 0.0.0.0 exposes the Werkzeug debugger to your whole Wi-Fi.
    # Set BANANA_DEBUG=1 only when you're coding on a trusted network.
    app.run(host="0.0.0.0", port=port, debug=os.environ.get("BANANA_DEBUG") == "1")