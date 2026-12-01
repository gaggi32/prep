//! Searching a website in Prep itself (docs/SITES.md): a window to sign in, and
//! downloads that use that sign-in. The page decides what to open
//! (src/lib/site/); here are the limits that hold whatever it asks for:
//!
//! - Only GET, only http(s), and only on the one website the user named. No
//!   redirect is followed: the page gets its address, checks it and asks again.
//! - Cookies stay here and in the window's own profile. The page never gets
//!   one, nothing is logged, and Claude isn't asked from here.
//! - The window shows websites, so it may call nothing of Prep (`is_site`,
//!   checked for every command) and can't open Prep's own pages.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{self, HeaderMap, HeaderValue};
use serde::{Deserialize, Serialize};
use tauri::webview::{Cookie, NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::imports::Code;
use crate::packs::MAX_READ;
use crate::{is_app_url, main_only, off_main, MAIN};

const LABEL: &str = "site";
/// Its own cookies and storage, apart from the app's. Never change it: the
/// sign-ins would be lost.
const PROFILE: [u8; 16] = *b"prep-site-signin";
/// As wry's own, but with SmartScreen: this window shows real websites. Other
/// options than the app's windows need another data folder, which it has.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI";
const MAX_ADDRESS: usize = 8_000;
/// Without anything from the site.
const QUIET: Duration = Duration::from_secs(25);
/// For one page or file.
const TOTAL: Duration = Duration::from_secs(300);
/// The longest pause the page may ask for: a site's Retry-After at most.
const MAX_WAIT: u64 = 10 * 60_000;
/// The only headers the page gets. Never Set-Cookie.
const HEADERS: &[header::HeaderName] = &[
    header::LOCATION,
    header::CONTENT_TYPE,
    header::CONTENT_LENGTH,
    header::CONTENT_DISPOSITION,
    header::ETAG,
    header::LAST_MODIFIED,
    header::RETRY_AFTER,
];

pub fn is_site(label: &str) -> bool {
    label == LABEL
}

/// The website that is searched, and how the window's browser names itself:
/// some sites end a sign-in that comes from another browser.
#[derive(Clone)]
struct Site {
    start: Url,
    agent: HeaderValue,
    languages: HeaderValue,
}

pub struct Sites {
    http: reqwest::Client,
    site: Mutex<Option<Site>>,
    /// Held while the window is made, so there is only one.
    making: tokio::sync::Mutex<()>,
}

impl Sites {
    pub fn new() -> reqwest::Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .connect_timeout(QUIET)
            .read_timeout(QUIET)
            .timeout(TOTAL)
            .build()?;
        Ok(Self { http, site: Mutex::new(None), making: tokio::sync::Mutex::new(()) })
    }

    fn site(&self) -> Result<Site, Code> {
        self.site.lock().map_err(|_| "internal")?.clone().ok_or("forbidden")
    }
}

/// Prep's own pages, and everything else that Tauri serves as "….localhost".
fn is_own(url: &Url) -> bool {
    let is_internal = url.host_str().is_some_and(|host| host.trim_end_matches('.').to_lowercase().ends_with(".localhost"));
    is_internal || is_app_url(url)
}

/// A website's address, or None.
fn web_address(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok().filter(|_| text.len() <= MAX_ADDRESS)?;
    let is_web = matches!(url.scheme(), "http" | "https") && url.host_str().is_some_and(|h| !h.is_empty());
    let has_login = !url.username().is_empty() || url.password().is_some();
    (is_web && !has_login && !is_own(&url)).then_some(url)
}

/// What the window may show. "about" is its empty page, and "blob" what some
/// sign-ins use; macOS also asks about frames.
fn may_show(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => !is_own(url),
        "about" | "blob" => true,
        _ => false,
    }
}

/// Where the user is, without anything a page can choose: they are about to
/// type a password.
fn title(url: &Url) -> String {
    match url.scheme() {
        "http" | "https" => format!("{} – sign in, then close this window", url.origin().ascii_serialization()),
        _ => "Prep".into(),
    }
}

// ---- the window -------------------------------------------------------------------

fn empty_page() -> Url {
    Url::parse("about:blank").expect("a fixed address")
}

fn build(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let dir = app.path().app_local_data_dir()?.join("site");
    let for_popups = app.clone();
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(empty_page()))
        .title("Prep")
        .inner_size(1000.0, 780.0)
        .min_inner_size(480.0, 400.0)
        .center()
        .focused(false)
        .visible(false)
        .data_directory(dir)
        .profile_identifier(PROFILE)
        .additional_browser_args(BROWSER_ARGS)
        // Files dropped here are the website's, not materials.
        .disable_drag_drop_handler()
        .on_navigation(may_show)
        // Some sign-ins open a new window: they go on in this one.
        .on_new_window(move |url, _| {
            if matches!(url.scheme(), "http" | "https") && may_show(&url) {
                let app = for_popups.clone();
                // Not from inside the browser's own event.
                tauri::async_runtime::spawn(async move {
                    if let Some(window) = app.get_webview_window(LABEL) {
                        let _ = window.navigate(url);
                    }
                });
            }
            NewWindowResponse::Deny
        })
        .on_download(|_, _| false)
        .on_page_load(|window, load| {
            if matches!(load.event(), PageLoadEvent::Started | PageLoadEvent::Finished) {
                let _ = window.set_title(&title(load.url()));
            }
        })
        .build()
}

/// The window, hidden when it is new. Some sign-ins only last as long as it
/// is there, so it stays until Prep ends.
async fn window(app: &AppHandle) -> Result<WebviewWindow, Code> {
    let sites = app.state::<Sites>();
    let _one = sites.making.lock().await;
    match app.get_webview_window(LABEL) {
        Some(window) => Ok(window),
        None => build(app).map_err(|e| {
            eprintln!("sign-in window: {e}");
            "internal"
        }),
    }
}

/// Hide it, with nothing running in it. Its sign-in stays.
fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
        let _ = window.navigate(empty_page());
    }
}

/// The user closed it: the search can go on.
pub fn closed(app: &AppHandle) {
    let app = app.clone();
    // Not from inside the window's own event.
    tauri::async_runtime::spawn(async move {
        hide(&app);
        let _ = app.emit_to(MAIN, "site-closed", ());
    });
}

// ---- cookies ----------------------------------------------------------------------

/// The Cookie header for these; None when there are none.
fn cookie_header(cookies: &[Cookie<'_>]) -> Option<HeaderValue> {
    let pairs: Vec<String> = cookies.iter().map(|c| format!("{}={}", c.name(), c.value())).collect();
    let mut value = HeaderValue::from_str(&pairs.join("; ")).ok().filter(|_| !pairs.is_empty())?;
    value.set_sensitive(true);
    Some(value)
}

/// The folder of a path: where a cookie without a path counts.
fn cookie_path(url: &Url) -> String {
    match url.path().rfind('/') {
        Some(end) if end > 0 => url.path()[..end].into(),
        _ => "/".into(),
    }
}

/// A cookie the site sets, for its own host only. One for a wider domain
/// could reach other websites, so it is only taken from the window itself.
fn own_cookie(text: &str, url: &Url) -> Option<Cookie<'static>> {
    let mut cookie = Cookie::parse(text.to_owned()).ok()?;
    let host = url.host_str()?.to_owned();
    let domain = match cookie.domain() {
        None => host,
        Some(d) if d.trim_start_matches('.').eq_ignore_ascii_case(&host) => format!(".{host}"),
        Some(_) => return None,
    };
    if cookie.secure() == Some(true) && url.scheme() != "https" {
        return None;
    }
    cookie.set_domain(domain);
    if !cookie.path().is_some_and(|p| p.starts_with('/')) {
        cookie.set_path(cookie_path(url));
    }
    Some(cookie)
}

/// Keep what the site sets, as a browser does: some sites only answer once
/// their cookie comes back.
async fn keep_cookies(app: &AppHandle, window: &WebviewWindow, url: &Url, headers: &HeaderMap) {
    let set: Vec<Cookie<'static>> = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| own_cookie(value.to_str().ok()?, url))
        .collect();
    if set.is_empty() {
        return;
    }
    let window = window.clone();
    let _ = off_main(app, move |_| {
        for cookie in set {
            // One that is over is deleted by setting it.
            let _ = window.set_cookie(cookie);
        }
        Ok(())
    })
    .await;
}

// ---- downloads ----------------------------------------------------------------------

/// What comes before the content: its length as four bytes, then this as JSON.
#[derive(Serialize)]
struct Head {
    status: u16,
    headers: BTreeMap<String, String>,
}

/// As a browser gives them to a page: each byte is one character.
fn shown_headers(headers: &HeaderMap) -> BTreeMap<String, String> {
    HEADERS
        .iter()
        .filter_map(|name| Some((name.as_str().to_owned(), headers.get(name)?)))
        .map(|(name, value)| (name, value.as_bytes().iter().map(|&b| char::from(b)).collect()))
        .collect()
}

fn framed(head: &Head, body: &[u8]) -> Result<Vec<u8>, Code> {
    let head = serde_json::to_vec(head).map_err(|_| "internal")?;
    let length = u32::try_from(head.len()).map_err(|_| "internal")?;
    let mut all = Vec::with_capacity(4 + head.len() + body.len());
    all.extend_from_slice(&length.to_le_bytes());
    all.extend_from_slice(&head);
    all.extend_from_slice(body);
    Ok(all)
}

fn failed(e: &reqwest::Error) -> Code {
    // Only what kind it is: its text has the address in it.
    if e.is_timeout() { "slow" } else { "offline" }
}

/// Get one address, with these cookies. A redirect isn't followed.
async fn get(http: &reqwest::Client, site: &Site, url: &Url, cookies: Option<HeaderValue>, max: u64) -> Result<(HeaderMap, Vec<u8>), Code> {
    let mut request = http
        .get(url.clone())
        .header(header::ACCEPT, "text/html,application/xhtml+xml,*/*;q=0.8")
        .header(header::USER_AGENT, site.agent.clone())
        .header(header::ACCEPT_LANGUAGE, site.languages.clone());
    if let Some(cookies) = cookies {
        request = request.header(header::COOKIE, cookies);
    }
    let mut response = request.send().await.map_err(|e| failed(&e))?;
    let headers = response.headers().clone();
    let mut body = Vec::new();
    // Of a redirect or an error, only the headers count.
    if response.status().is_success() {
        if response.content_length().is_some_and(|n| n > max) {
            return Err("too_large");
        }
        while let Some(part) = response.chunk().await.map_err(|e| failed(&e))? {
            if (body.len() + part.len()) as u64 > max {
                return Err("too_large");
            }
            body.extend_from_slice(&part);
        }
    }
    let head = Head { status: response.status().as_u16(), headers: shown_headers(&headers) };
    Ok((headers, framed(&head, &body)?))
}

// ---- commands -----------------------------------------------------------------------
// Errors are codes: src/lib/site/ has the texts.

#[derive(Deserialize)]
pub struct Browser {
    agent: String,
    languages: String,
}

/// The website the user named. Only it can be asked for anything from now on.
#[tauri::command]
pub async fn site_open(app: AppHandle, window: WebviewWindow, address: String, browser: Browser) -> Result<(), String> {
    main_only(&window)?;
    let start = web_address(&address).ok_or("bad_message")?;
    let value = |text: &str| HeaderValue::from_str(text).ok().filter(|v| v.len() <= 500).ok_or("bad_message");
    let site = Site { start, agent: value(&browser.agent)?, languages: value(&browser.languages)? };
    *app.state::<Sites>().site.lock().map_err(|_| "internal")? = Some(site);
    Ok(())
}

#[tauri::command]
pub async fn site_get(app: AppHandle, window: WebviewWindow, url: String, max: u64) -> Result<tauri::ipc::Response, String> {
    main_only(&window)?;
    let site = app.state::<Sites>().site()?;
    let url = web_address(&url).filter(|u| u.origin() == site.start.origin()).ok_or("forbidden")?;
    let browser = self::window(&app).await?;
    let (from, at) = (browser.clone(), url.clone());
    // Never on the main thread: on Windows, reading cookies there never ends.
    let cookies = off_main(&app, move |_| from.cookies_for_url(at).map_err(|_| "internal".into())).await?;
    let http = app.state::<Sites>().http.clone();
    let (headers, framed) = get(&http, &site, &url, cookie_header(&cookies), max.min(MAX_READ)).await?;
    keep_cookies(&app, &browser, &url, &headers).await;
    Ok(tauri::ipc::Response::new(framed))
}

/// A pause. The page's own timers are slowed down while its window is hidden.
#[tauri::command]
pub async fn site_wait(window: WebviewWindow, ms: u64) -> Result<(), String> {
    main_only(&window)?;
    tokio::time::sleep(Duration::from_millis(ms.min(MAX_WAIT))).await;
    Ok(())
}

/// Show the website, to sign in there. Where that leads is up to the website.
#[tauri::command]
pub async fn site_sign_in(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    let site = app.state::<Sites>().site()?;
    let browser = self::window(&app).await?;
    let _ = browser.set_title(&title(&site.start));
    browser.navigate(site.start).map_err(|_| "internal")?;
    // For tests beside someone who is using the computer.
    #[cfg(debug_assertions)]
    if std::env::var_os("PREP_DEV_HIDDEN").is_some() {
        return Ok(());
    }
    let _ = browser.unminimize();
    browser.show().and_then(|()| browser.set_focus()).map_err(|_| "internal".into())
}

/// The user goes on in Prep.
#[tauri::command]
pub async fn site_hide(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    hide(&app);
    Ok(())
}

/// Sign out everywhere: all that the window has kept is deleted. Before macOS
/// 14 it has no profile of its own, so there the search is deleted too.
#[tauri::command]
pub async fn site_forget(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    let browser = self::window(&app).await?;
    hide(&app);
    off_main(&app, move |_| browser.clear_all_browsing_data().map_err(|_| "internal".into())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn only_websites_are_opened_and_never_preps_own_pages() {
        for good in ["https://school.example/course?id=1", "http://school.example", "https://localhost.example/"] {
            assert!(web_address(good).is_some() && may_show(&url(good)), "{good}");
        }
        for own in [
            "http://tauri.localhost/index.html",
            "https://TAURI.localhost./",
            "http://ipc.localhost/db_select",
            "http://asset.localhost/x",
            "tauri://localhost/",
        ] {
            assert!(web_address(own).is_none() && !may_show(&url(own)), "{own}");
        }
        for bad in ["file:///C:/secret.txt", "javascript:alert(1)", "data:text/html,x", "ftp://school.example/"] {
            assert!(web_address(bad).is_none() && !may_show(&url(bad)), "{bad}");
        }
        for bad in ["https://user:pass@school.example/", "school.example", "about:blank", ""] {
            assert!(web_address(bad).is_none(), "{bad}");
        }
        assert!(web_address(&format!("https://school.example/{}", "x".repeat(MAX_ADDRESS))).is_none());
        assert!(is_site(LABEL) && !is_site(MAIN));
    }

    #[test]
    fn the_title_says_where_one_signs_in() {
        assert!(title(&url("https://school.example/login?next=bank.example")).starts_with("https://school.example – "));
        assert!(title(&url("http://school.example:8080/")).starts_with("http://school.example:8080 – "));
        assert!(title(&url("https://bücher.example/")).starts_with("https://xn--bcher-kva.example – "));
        assert_eq!(title(&empty_page()), "Prep");
    }

    #[test]
    fn a_site_only_sets_cookies_for_its_own_host() {
        let at = url("https://moodle.school.example/course/view.php");
        let kept = own_cookie("a=1; HttpOnly; Secure; SameSite=Lax", &at).unwrap();
        assert_eq!((kept.domain(), kept.path(), kept.http_only()), (Some("moodle.school.example"), Some("/course"), Some(true)));
        let kept = own_cookie("a=1; Domain=Moodle.school.example; Path=/", &at).unwrap();
        assert_eq!((kept.domain(), kept.path()), (Some("moodle.school.example"), Some("/")));
        for other in ["a=1; Domain=school.example", "a=1; Domain=example", "a=1; Domain=bank.example", "nothing"] {
            assert!(own_cookie(other, &at).is_none(), "{other}");
        }
        assert!(own_cookie("a=1; Secure", &url("http://school.example/")).is_none());
        assert_eq!(cookie_path(&url("https://school.example/x")), "/");

        assert!(cookie_header(&[]).is_none());
        let both = cookie_header(&[Cookie::new("a", "1"), Cookie::new("b", "2=3")]).unwrap();
        assert_eq!(both, "a=1; b=2=3");
        assert!(both.is_sensitive(), "it is never shown in an error");
    }

    /// Answers once, and gives back what it was asked.
    fn serve(answer: Vec<u8>) -> (Url, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = url(&format!("http://{}/page", listener.local_addr().unwrap()));
        let served = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut asked = Vec::new();
            let mut part = [0; 1024];
            while !asked.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut part).unwrap();
                assert!(n > 0);
                asked.extend_from_slice(&part[..n]);
            }
            let _ = stream.write_all(&answer);
            String::from_utf8(asked).unwrap()
        });
        (at, served)
    }

    fn fetch(answer: &str, max: u64) -> (Result<(serde_json::Value, Vec<u8>), Code>, String) {
        let (at, served) = serve(answer.as_bytes().to_vec());
        let site = Site {
            start: at.clone(),
            agent: HeaderValue::from_static("Browser/1"),
            languages: HeaderValue::from_static("de-CH"),
        };
        let http = Sites::new().unwrap().http;
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let got = runtime.block_on(get(&http, &site, &at, cookie_header(&[Cookie::new("s", "secret")]), max));
        let got = got.map(|(_, all)| {
            let end = 4 + u32::from_le_bytes(all[..4].try_into().unwrap()) as usize;
            (serde_json::from_slice(&all[4..end]).unwrap(), all[end..].to_vec())
        });
        (got, served.join().unwrap())
    }

    #[test]
    fn a_page_comes_with_the_sign_in_and_without_its_cookies() {
        let (got, asked) = fetch(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: s=new\r\nX-Other: 1\r\nContent-Length: 2\r\n\r\nhi",
            10,
        );
        let (head, body) = got.unwrap();
        assert_eq!(body, b"hi");
        assert_eq!(head, serde_json::json!({ "status": 200, "headers": { "content-type": "text/html", "content-length": "2" } }));
        let asked = asked.to_lowercase();
        assert!(asked.starts_with("get /page http/1.1"));
        for part in ["cookie: s=secret", "user-agent: browser/1", "accept-language: de-ch"] {
            assert!(asked.contains(part), "{part}");
        }
        assert!(!asked.contains("referer") && !asked.contains("prep"));
    }

    #[test]
    fn redirects_are_not_followed_and_too_much_is_refused() {
        // Followed, it would ask this server again, which answers only once.
        let (got, _) = fetch("HTTP/1.1 302 Found\r\nLocation: /logout\r\nContent-Length: 3\r\n\r\nbye", 10);
        let (head, body) = got.unwrap();
        assert_eq!((head["status"].as_u64(), head["headers"]["location"].as_str(), body.len()), (Some(302), Some("/logout"), 0));

        assert_eq!(fetch("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n", 10).0, Err("too_large"));
        // Whatever its length says, or when it says none.
        assert_eq!(fetch("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n12345678901", 10).0, Err("too_large"));
        assert_eq!(fetch("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nhalf", 50).0, Err("offline"));
    }
}
