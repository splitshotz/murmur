import time
from pathlib import Path

from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"
DEBUG_DIR = Path.home() / ".cache" / "murmur"

CODE_INPUTS = ", ".join(
    [
        'input[name="verificationCode"]',
        'input[name="security_code"]',
        'input[name="approvals_code"]',
        'input[autocomplete="one-time-code"]',
        'input[inputmode="numeric"]',
        'input[aria-label*="code" i]',
    ]
)
SEND_CODE = 'button:has-text("Send security code"), [role=button]:has-text("Send security code"), button:has-text("Send code"), [role=button]:has-text("Send code")'
ERRORS = '#slfErrorAlert, [role="alert"], div:has-text("Sorry, your password was incorrect")'


BAD_PHRASES = [
    ("login information you entered is incorrect", "Instagram says the username or password is wrong."),
    ("password was incorrect", "Instagram says the password is wrong."),
    ("please wait a few minutes before you try again", "Instagram wants you to wait a few minutes before trying again."),
    ("we couldn't connect to instagram", "Instagram couldn't be reached from the PC. Try again in a minute."),
    ("the code you entered", "That code didn't work. Try a new one."),
]


class WebLoginError(Exception):
    pass


def _visible(page, sel):
    for el in page.query_selector_all(sel):
        try:
            if el.is_visible():
                return el
        except Exception:
            pass
    return None


def _shot(page, name):
    try:
        DEBUG_DIR.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(DEBUG_DIR / name))
    except Exception:
        pass


def browser_login(username, password, ask_code, hint=lambda s: None, timeout=300):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=["--disable-blink-features=AutomationControlled"])
        ctx = browser.new_context(user_agent=UA, locale="en-US", timezone_id="America/Chicago", viewport={"width": 1280, "height": 900})
        page = ctx.new_page()
        try:
            page.goto("https://www.instagram.com/accounts/login/", wait_until="domcontentloaded")
            page.wait_for_selector('input[name="email"], input[name="username"]', timeout=30000)
            page.fill('input[name="email"], input[name="username"]', username)
            page.fill('input[name="pass"], input[name="password"]', password)
            page.keyboard.press("Enter")
            deadline = time.time() + timeout
            last_code_at = 0
            while time.time() < deadline:
                sid = next((c["value"] for c in ctx.cookies() if c["name"] == "sessionid" and c["value"]), None)
                if sid:
                    return sid
                code_box = _visible(page, CODE_INPUTS)
                if code_box and time.time() - last_code_at > 6:
                    url = page.url
                    kind = "2fa" if "two_factor" in url or "two-factor" in url else "challenge"
                    _shot(page, "login-code.png")
                    code = ask_code(kind)
                    code_box.fill("")
                    code_box.type(code, delay=40)
                    page.keyboard.press("Enter")
                    last_code_at = time.time()
                    page.wait_for_timeout(4000)
                    continue
                send = _visible(page, SEND_CODE)
                if send:
                    send.click()
                    page.wait_for_timeout(3000)
                    continue
                err = _visible(page, ERRORS)
                if err:
                    text = (err.inner_text() or "").strip()
                    if text:
                        _shot(page, "login-error.png")
                        raise WebLoginError(text[:300])
                body = ""
                try:
                    body = page.inner_text("body")[:3000].lower()
                except Exception:
                    pass
                for phrase, msg in BAD_PHRASES:
                    if phrase in body:
                        _shot(page, "login-error.png")
                        raise WebLoginError(msg)
                if "check your notifications" in body or "approve" in body and "login" in body:
                    hint("Instagram wants you to approve this login. Open the Instagram app on your phone and tap that it was you.")
                page.wait_for_timeout(1500)
            _shot(page, "login-timeout.png")
            raise WebLoginError("Timed out waiting for Instagram to finish signing in")
        finally:
            browser.close()
