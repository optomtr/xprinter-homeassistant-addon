// Страница дополнения (ingress HA): вход номер → код → облачный пароль, состояние, «Отключить». Пути относительные — ingress режет префикс.
(() => {
  "use strict";
  const view = document.getElementById("view");
  const dialog = document.getElementById("dialog");
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const WORDS = {
    phone_invalid: "Telegram не принял номер. Проверьте его: +998 и 9 цифр.",
    code_invalid: "Неверный код. Возьмите последний код из приложения Telegram.",
    password_invalid: "Неверный облачный пароль.",
    api_not_configured: "Сначала впишите api_id и api_hash в настройках дополнения.",
    no_login: "Вход начался заново — введите номер ещё раз.",
    telegram_failed: "Telegram не ответил. Попробуйте ещё раз через минуту.",
    internal: "Не получилось. Попробуйте ещё раз.",
  };
  const say = (body) => (body.error === "flood_wait" ? `Telegram просит подождать ${body.seconds || Math.ceil(((body.retryAt || Date.now()) - Date.now()) / 1000)} с и попробовать снова.` : WORDS[body.error] || WORDS.internal);
  let phoneMasked = "";
  let busy = false;

  async function api(path, body) {
    const res = await fetch(path, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({ error: "internal" }));
    if (!res.ok) throw data;
    return data;
  }
  const shagi = (n) => '<div class="shagi" aria-hidden="true">' + [1, 2, 3].map((i) => `<i class="${i < n ? "past" : i === n ? "on" : ""}"></i>`).join("") + "</div>";
  const fmt = (ms) => {
    if (!ms) return "—";
    const d = new Date(ms), today = new Date();
    const hm = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === today.toDateString() ? hm : `${d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })} ${hm}`;
  };

  function form(html, onSubmit) {
    view.innerHTML = html;
    const f = view.querySelector("form");
    const err = view.querySelector(".err");
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      const b = f.querySelector("button[type=submit]");
      b.disabled = true;
      err.textContent = "";
      try { await onSubmit(new FormData(f)); } catch (x) { err.textContent = say(x); } finally { busy = false; b.disabled = false; }
    });
    const first = f.querySelector("input");
    if (first) first.focus();
  }

  function netApi() {
    view.innerHTML = `<div class="vhod"><h1>Вход в Telegram</h1><div class="sub">аккаунт компании, от которого клиентам уйдут сообщения</div>${shagi(1)}
      <div class="pl or"><b>Сначала ключи приложения.</b> Впишите api_id и api_hash в «Настройки» этого дополнения в Home Assistant и перезапустите его. Где взять: my.telegram.org → API development tools.</div>
      <button type="button" class="btn full" disabled>Получить код</button></div>`;
  }

  function stepPhone() {
    form(`<form class="vhod"><h1>Вход в Telegram</h1><div class="sub">аккаунт компании, от которого клиентам уйдут сообщения</div>${shagi(1)}
      <div class="pole"><label for="phone">Номер телефона аккаунта</label><input class="in" id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" value="+998 " required></div>
      <div class="niz"><span class="st g"><i></i>api_id и api_hash заданы</span><span class="sub">шаг 1 из 3</span></div>
      <button type="submit" class="btn main full">Получить код</button><div class="err" role="alert"></div>
      <div class="pl"><b>Код придёт в приложение Telegram</b> на этом номере — не SMS. Сеанс появится в Telegram → Настройки → Устройства как «BMS Telegram».</div></form>`,
    async (fd) => { const r = await api("ui/login/phone", { phone: fd.get("phone") }); phoneMasked = r.phoneMasked || ""; stepCode(); });
  }

  function stepCode() {
    form(`<form class="vhod"><h1>Код из Telegram</h1><div class="sub">отправлен в приложение Telegram${phoneMasked ? " на " + esc(phoneMasked) : ""}</div>${shagi(2)}
      <div class="pole"><label for="code">Код</label><input class="in kod" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required></div>
      <div class="niz"><button type="button" class="link" id="other">Другой номер</button><span class="sub">шаг 2 из 3</span></div>
      <button type="submit" class="btn main full">Войти</button><div class="err" role="alert"></div></form>`,
    async (fd) => { const r = await api("ui/login/code", { code: fd.get("code") }); if (r.stage === "password") stepPassword(); else load(); });
    view.querySelector("#other").addEventListener("click", stepPhone);
  }

  function stepPassword() {
    form(`<form class="vhod"><h1>Облачный пароль</h1><div class="sub">у аккаунта включена двухэтапная проверка</div>${shagi(3)}
      <div class="pole"><label for="pw">Пароль</label><div class="sek-in"><input class="in" id="pw" name="password" type="password" autocomplete="current-password" required><button type="button" class="btn" id="show">Показать</button></div></div>
      <div class="niz"><span></span><span class="sub">шаг 3 из 3</span></div>
      <button type="submit" class="btn main full">Войти</button><div class="err" role="alert"></div>
      <div class="pl"><b>Пароль не сохраняется.</b> Он нужен один раз для входа; дальше дополнение хранит только зашифрованный сеанс.</div></form>`,
    async (fd) => { await api("ui/login/password", { password: fd.get("password") }); load(); });
    const pw = view.querySelector("#pw"), show = view.querySelector("#show");
    show.addEventListener("click", () => { const open = pw.type === "password"; pw.type = open ? "text" : "password"; show.textContent = open ? "Скрыть" : "Показать"; });
  }

  function row(m) {
    const st = m.status === "read" ? `<span class="st g"><i></i>Прочитано ${esc(fmt(m.readAt))}</span>`
      : m.status === "sent" ? '<span class="st g"><i></i>Отправлено</span>'
      : `<span class="st r"><i></i>${esc(({ rate_limited: "Лимит часа", flood_wait: "Telegram просит подождать", new_limit: "Лимит новых", privacy: "Закрыто настройками клиента", peer_invalid: "Контакт устарел", not_connected: "Не подключён" })[m.error] || "Не ушло")}</span>`;
    const from = [m.leadId ? "из ERP" : "", m.by || ""].filter(Boolean).join(" · ");
    return `<div class="str"><span class="tm">${esc(fmt(m.sentAt || m.createdAt))}</span><div><div class="nm">${esc(m.peerName || "—")}</div><div class="sb">${esc(from)}${m.text ? (from ? " · " : "") + "«" + esc(m.text.length > 70 ? m.text.slice(0, 70) + "…" : m.text) + "»" : ""}</div></div>${st}</div>`;
  }

  async function connected(s) {
    const list = await api("ui/messages").catch(() => ({ items: [] }));
    const left = Math.max(0, s.limits.hourMax - s.limits.hourUsed);
    const flood = s.floodUntil ? `<span class="st o"><i></i>Telegram просит подождать до ${esc(fmt(s.floodUntil))}</span>` : '<span class="st g"><i></i>Подключён</span>';
    const a = s.account || {};
    view.innerHTML = `<div class="head"><div><h1>Telegram компании</h1><div class="sub">сообщения клиентам о встречах из BMS ERP</div></div>${flood}</div>
      <div class="ryad">
        <div class="lime"><div class="q">Можно отправить ещё в этот час</div><div class="n">${left} из ${s.limits.hourMax}</div><div class="l">пауза между сообщениями 3 с</div></div>
        <div class="kp"><div class="l">Сегодня</div><div class="n">${s.todaySent}</div><div class="s">ушло клиентам</div></div>
        <div class="kp"><div class="l">Новые собеседники</div><div class="n">${s.limits.newToday} из ${s.limits.newMax}</div><div class="s">за сутки</div></div>
        <div class="kp"><div class="l">Не ушло</div><div class="n">${s.errors7d}</div><div class="s">за 7 дней</div></div>
      </div>
      <div class="blok"><div class="blok-h"><h2>Аккаунт</h2></div>
        <div class="akk"><span class="ava">${esc((a.name || "?").trim().charAt(0).toUpperCase())}</span><div><div class="nm">${esc(a.name || "—")}</div><div class="sub">${esc([a.username && "@" + a.username, a.phoneMasked].filter(Boolean).join(" · "))}</div></div></div>
        <div class="kz"><span>Сеанс на диске</span><b>зашифрован · не входит в резервные копии HA</b><span>Журнал отправок хранится</span><b>90 дней</b></div></div>
      <div class="blok"><div class="blok-h"><h2>Отслеживается чатов: ${Number(s.watched) || 0}</h2></div>
        <div class="sub">BMS ERP видит переписку только с теми людьми, которых сама связала с лидом. Остальные чаты, группы и каналы дополнение не сохраняет и в ERP не передаёт. Новые сообщения этих чатов хранятся здесь 30 дней.</div></div>
      <div class="blok"><div class="blok-h"><h2>Последние отправки</h2></div>${list.items.length ? list.items.map(row).join("") : '<div class="pusto">Отправок ещё не было — их делает BMS ERP из карточки лида</div>'}</div>
      <div class="blok"><div class="blok-h"><h2>Защита от блокировки</h2></div><div class="sub">Не больше 20 сообщений в час и 3 с между ними · не больше 5 новых собеседников в сутки · одно сообщение — одному человеку, рассылок нет · если Telegram просит подождать — ждём сколько сказано.</div></div>
      <div class="blok danger-z"><div class="blok-h"><div><h2>Отключить Telegram</h2><div class="sub">сеанс завершится в Telegram и удалится с диска дополнения</div></div><button type="button" class="btn danger" id="off">Отключить</button></div></div>`;
    view.querySelector("#off").addEventListener("click", openDialog);
  }

  let opener = null;
  function openDialog(e) {
    opener = e.currentTarget;
    dialog.hidden = false;
    document.getElementById("dlgCancel").focus();
  }
  function closeDialog() {
    dialog.hidden = true;
    if (opener) opener.focus();
  }
  document.getElementById("dlgCancel").addEventListener("click", closeDialog);
  dialog.addEventListener("click", (e) => { if (e.target === dialog) closeDialog(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !dialog.hidden) closeDialog(); });
  document.getElementById("dlgOk").addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try { await api("ui/logout", {}); } catch { /* the page reloads state anyway */ }
    e.currentTarget.disabled = false;
    dialog.hidden = true;
    load();
  });

  async function load() {
    try {
      const s = await api("ui/status");
      if (!s.apiConfigured && !s.connected) return netApi();
      if (s.stage === "connected") return connected(s);
      if (s.stage === "code") return stepCode();
      if (s.stage === "password") return stepPassword();
      return stepPhone();
    } catch {
      view.innerHTML = '<div class="vhod"><h1>Нет связи с дополнением</h1><div class="sub">Обновите страницу через минуту.</div></div>';
    }
  }
  load();
})();
