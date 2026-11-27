const PATH = '/api/admin/google-drive';
const PERSONAL_SETUP_URL = 'https://console.cloud.google.com/auth/overview/personal?apis=ws%2Cwsmcp%2Ctasksmcp&clientType=web&isAgent=true';
const OAUTH_POPUP_KEY = 'whiteboard.drive.oauthPopup';
const OAUTH_CHANNEL_PREFIX = 'whiteboard-drive-oauth:';
const OAUTH_RETURN_TIMEOUT = 11 * 60 * 1000; // Allow the callback to load after the server's ten-minute authorization window.
const POPUP_TOKEN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const STATUS = {
  unconfigured: '等待配置',
  pending: '等待 Google 授权',
  connected: '已连接 Google Drive MCP',
  reconnect: '需要重新授权 Google Drive',
};
const OAUTH_RESULT = {
  connected: 'Google Drive MCP 已连接，产出资料夹已就绪。',
  declined: 'Google 授权未完成，可重新发起。',
  expired: '这次授权已过期或白板会话已结束，请重新发起。',
  scopes: 'Google 授权缺少读取或新增文件的权限。请重新授权并勾选两项权限。',
  folder: 'Google 账号无法读取指定的参考资料夹，请核对链接和账号。',
  output: 'Google Drive 产出资料夹无法写入，请核对它的状态后重试。',
  forbidden: 'Google 拒绝访问，请核对账号和指定资料夹的权限。',
  review: 'Google 要求确认这次操作。请选择允许此连接访问的资料夹，或在 Google Drive 创建产出资料夹后填写它的链接。',
  service: 'Google Drive MCP 服务暂不可用。请确认项目已启用 Drive API 和 Drive MCP API，并勾选客户端的 AI-powered agent 选项。',
  screening: '资料内容检查发现可疑指令。请核对指定资料夹的名称和内容。',
  client_credentials: 'Google 拒绝了 OAuth 客户端凭据。请在白板保存同一 Google OAuth 客户端的 Client ID 和 Client Secret，再重新授权。',
  redirect_uri: 'Google 拒绝了 OAuth 回调网址。请将下方的网址原样添加到 Google 客户端的授权重定向 URI，再重新授权。',
  authorization_code: 'Google 无法验证这次授权。请在当前浏览器重新发起授权。',
  token_exchange: '白板未能从 Google 获取访问权限。请重新发起授权。',
  offline_token: 'Google 未授予持续访问权限。请重新授权并同意白板访问 Drive。',
  reference_check: 'Google Drive MCP 未能核对参考资料夹。请确认授权时使用的 Google 账号可以打开该资料夹，再重试。',
  output_check: 'Google Drive MCP 未能设置产出资料夹。请在 Drive 核对可编辑且仅限指定人员访问的资料夹，然后填写链接并重新授权。',
  save_connection: '白板未能保存 Google Drive 连接。请刷新后重新授权。',
  quota: 'Google Drive 暂时限制了请求次数。请稍后重新授权。',
  failed: 'Google 授权未能完成。请核对 OAuth 凭据、回调网址及 Google 账号后重试。',
};

function knownResult(value) {
  return typeof value === 'string' && Object.hasOwn(OAUTH_RESULT, value);
}

function authorizationIssue(settings) {
  const result = settings.authorization_issue?.result;
  return settings.enabled && result !== 'connected' && knownResult(result) ? result : null;
}

function signalOAuthReturn(result) {
  try {
    const id = sessionStorage.getItem(OAUTH_POPUP_KEY);
    if (!POPUP_TOKEN.test(id || '')) return;
    sessionStorage.removeItem(OAUTH_POPUP_KEY);
    const channel = new BroadcastChannel(OAUTH_CHANNEL_PREFIX + id);
    channel.postMessage(result);
    channel.close();
  } catch {
    // The callback still shows the result if tab messaging is unavailable.
  }
}

function openOAuthPopup(onReturn, notify) {
  let popup;
  try {
    popup = window.open('about:blank', '_blank', 'popup,width=740,height=800');
  } catch {
    // Some browsers throw when a popup is blocked.
  }
  if (!popup || popup === window) {
    notify('未能打开 Google 授权窗口。请允许白板打开弹出窗口，再重试。', true);
    return null;
  }
  let channel;
  try {
    const id = crypto.randomUUID();
    popup.opener = null;
    popup.sessionStorage.setItem(OAUTH_POPUP_KEY, id);
    popup.document.title = 'Google Drive 授权';
    if (popup.document.body) popup.document.body.textContent = '正在打开 Google 授权…';
    channel = new BroadcastChannel(OAUTH_CHANNEL_PREFIX + id);
  } catch {
    popup.close();
    notify('未能准备 Google 授权窗口。请重新发起授权。', true);
    return null;
  }
  function stopListening() {
    clearTimeout(timeout);
    channel.close();
  }
  const timeout = setTimeout(stopListening, OAUTH_RETURN_TIMEOUT);
  channel.addEventListener('message', ({ data }) => {
    if (!knownResult(data)) return;
    stopListening();
    onReturn(data);
  });
  return { popup, stopListening };
}

function googleAuthorizationUrl(value) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (url?.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' || url.username || url.password) {
    throw new Error('未获得有效的 Google 授权链接，请重试。');
  }
  return url.href;
}

export function createGoogleDriveUI({ target, api, node, notify, user, loadAgents }) {
  let lastPopup;
  let refreshRequest = 0;

  function showOAuthResult(result, settings, inline) {
    if (result === 'connected' && settings.status !== 'connected') return;
    if (inline && result === authorizationIssue(settings)) return;
    notify(OAUTH_RESULT[result], result !== 'connected');
  }

  function field(label, name, value, options = {}) {
    const input = node('input');
    Object.assign(input, { name, value, ...options });
    const wrap = node('label', label);
    wrap.append(input);
    return wrap;
  }

  function externalLink(label, url) {
    const link = node('a', label);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function grant(agent, name, label, selected) {
    const checkbox = node('input');
    Object.assign(checkbox, { type: 'checkbox', name, value: String(agent.id), checked: selected.includes(agent.id) });
    checkbox.setAttribute('aria-label', agent.name + ' ' + label);
    const wrap = node('label', null, 'drive-grant-choice');
    wrap.append(checkbox, document.createTextNode(label));
    return wrap;
  }

  function render(settings, agents, screeningAccepted = false) {
    const form = node('form', null, 'stack drive-settings');
    const status = node('p', '', 'muted');
    status.setAttribute('role', 'status');
    const alert = node('p', '', 'notice error-notice');
    alert.setAttribute('role', 'alert');
    function showConnection(current) {
      status.textContent = current.enabled ? STATUS[current.status] : '白板尚未配置 Google Drive 凭据密钥。';
      const issue = authorizationIssue(current);
      alert.textContent = issue ? OAUTH_RESULT[issue] : '';
      alert.hidden = !issue;
    }
    showConnection(settings);
    const callback = field('OAuth 回调网址', 'redirect_uri', settings.redirect_uri, { readOnly: true });
    target.replaceChildren(status, alert, form);
    if (!settings.enabled) {
      form.append(callback);
      return form;
    }

    const setupActions = node('div', null, 'drive-settings-actions');
    const openSetup = node('button', '在新窗口打开 Google Personal 设置', 'text-button');
    openSetup.type = 'button';
    setupActions.append(openSetup);
    const setupFallback = field('Google Personal 设置链接', 'personal_setup_url', PERSONAL_SETUP_URL, { readOnly: true });
    setupFallback.hidden = true;
    openSetup.addEventListener('click', () => {
      let popup;
      try {
        popup = window.open('about:blank', '_blank', 'popup,width=1080,height=800');
        if (popup && popup !== window) {
          popup.opener = null;
          popup.location.replace(PERSONAL_SETUP_URL);
          setupFallback.hidden = true;
          return;
        }
      } catch {
        if (popup && popup !== window) popup.close();
      }
      setupFallback.hidden = false;
      const input = setupFallback.querySelector('input');
      input.focus();
      input.select();
      notify('浏览器未能打开新窗口，可以复制 Google Personal 设置链接。', true);
    });

    form.append(
      setupActions,
      setupFallback,
      node('p', '使用免费 Standard 层。创建 Web application 客户端，勾选 Use this client for an AI-powered agent，并填入下方回调网址。', 'muted'),
      callback,
      field('Personal 模式 Client ID', 'client_id', settings.client_id, { required: true, maxLength: 255, autocomplete: 'off' }),
      field('Client Secret', 'client_secret', '', { type: 'password', maxLength: 255, autocomplete: 'new-password' }),
      field('参考资料夹链接或 ID（选填）', 'read_folder_id', settings.read_folder_id, { maxLength: 2048, autocomplete: 'off' }),
      field('产出资料夹链接或 ID', 'output_folder_id', settings.output_folder_id ?? '', {
        maxLength: 2048, autocomplete: 'off', placeholder: '留空由白板创建',
      }),
      node('p', '参考资料夹可留空并先保存、授权。有新增产出权限的 Agent 可在授权后写入。设置参考资料夹后，白板才向有读取权限的 Agent 提供其中的文件。Google 会请求读取此账号的 Drive 文件。', 'muted'),
    );
    const pendingOutput = node('p', '上次创建产出资料夹的结果待确认。请在 Drive 核对并填入产出资料夹的链接或 ID。', 'muted');
    form.append(pendingOutput);

    const grants = node('fieldset', null, 'drive-grants');
    grants.append(node('legend', 'Agent 权限'));
    for (const agent of agents) {
      const row = node('div', null, 'drive-grant-row');
      row.append(node('span', agent.name), grant(agent, 'readers', '读参考资料', settings.readers), grant(agent, 'writers', '新增产出', settings.writers));
      grants.append(row);
    }
    if (!agents.length) grants.append(node('p', '请先在「成员与 Agent」添加启用的 Agent。', 'muted'));
    form.append(grants);
    if (settings.output_folder_id) {
      form.append(externalLink('在 Google Drive 查看产出资料夹', 'https://drive.google.com/drive/folders/' + encodeURIComponent(settings.output_folder_id)));
    }

    const screeningInfo = node('p', '白板会核对工具参数，检查可见文字中的常见提示词注入标记，并把 Drive 内容作为资料处理。规则检查可能漏过恶意指令。', 'muted');
    screeningInfo.id = 'driveScreeningInfo';
    const screening = node('input');
    Object.assign(screening, { type: 'checkbox', name: 'accept_screening', checked: screeningAccepted });
    screening.setAttribute('aria-describedby', screeningInfo.id);
    const screeningLabel = node('label', null, 'drive-screening-choice');
    screeningLabel.append(screening, node('span', '我了解资料内容检查的局限'));
    form.append(screeningInfo, screeningLabel);

    const actions = node('div', null, 'drive-settings-actions');
    const save = node('button', '保存设置');
    const connect = node('button');
    const disconnect = node('button', '断开连接', 'danger');
    Object.assign(save, { type: 'submit', value: 'save' });
    Object.assign(connect, { type: 'submit', value: 'connect' });
    disconnect.type = 'button';
    actions.append(save, connect, disconnect);
    form.append(actions);

    const secret = form.elements.client_secret;
    function updateSettingsStatus(current) {
      showConnection(current);
      const connected = current.status === 'connected';
      const canDisconnect = connected || current.status === 'reconnect';
      save.className = connected ? 'primary' : 'secondary';
      connect.className = connected ? 'secondary' : 'primary';
      connect.textContent = canDisconnect ? '保存并前往 Google 重新授权（新窗口）' : '保存并前往 Google 授权（新窗口）';
      disconnect.hidden = !canDisconnect;
      secret.required = !current.client_id;
      secret.placeholder = current.client_id ? '已保存，留空沿用' : '';
      form.elements.output_folder_id.required = Boolean(current.output_pending);
      pendingOutput.hidden = !current.output_pending;
    }
    updateSettingsStatus(settings);

    let busy = false;
    let edits = 0;
    form.addEventListener('input', () => { edits += 1; });
    function setBusy(value) {
      busy = value;
      save.disabled = connect.disabled = disconnect.disabled = value;
    }
    const active = currentUser => currentUser === user() && target.contains(form) && !target.closest('[hidden]');

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const currentUser = user();
      const authorize = event.submitter === connect;
      if (authorize && !screening.checked) {
        notify('请阅读资料内容检查说明并勾选确认，再前往 Google 授权。', true);
        screening.focus();
        return;
      }
      const fields = new FormData(form);
      const body = {
        version: settings.version,
        client_id: fields.get('client_id'),
        client_secret: fields.get('client_secret'),
        read_folder_id: fields.get('read_folder_id'),
        output_folder_id: fields.get('output_folder_id'),
        readers: fields.getAll('readers').map(Number),
        writers: fields.getAll('writers').map(Number),
      };
      const screeningAccepted = screening.checked;
      const submittedEdits = edits;
      let assigned = false;
      let saved;
      async function onReturn(result) {
        if (!assigned || lastPopup !== attempt || currentUser !== user()) return;
        const request = ++refreshRequest;
        try {
          const current = await api(PATH);
          if (request !== refreshRequest || lastPopup !== attempt || currentUser !== user()) return;
          const sameForm = target.contains(form);
          const canUpdate = sameForm && (!busy || settings.version === saved.version)
            && current.version >= settings.version;
          if (canUpdate) {
            if (!busy && submittedEdits === edits) {
              render(current, agents, screening.checked);
            } else {
              updateSettingsStatus(current);
              if (current.enabled && (current.version === saved.version ||
                  (result === 'connected' && current.version === saved.version + 1))) {
                settings = current;
              }
            }
          }
          showOAuthResult(result, current, canUpdate && !target.closest('[hidden]'));
        } catch {
          if (currentUser === user() && lastPopup === attempt) {
            notify('Google 授权已返回。暂时无法刷新连接状态，请重新打开 Google Drive 设置查看。', true);
          }
        }
      }
      const attempt = authorize ? openOAuthPopup(onReturn, notify) : null;
      if (authorize && !attempt) return;
      if (attempt) notify('');
      setBusy(true);
      try {
        saved = await api(PATH, 'PUT', body);
        lastPopup?.stopListening();
        lastPopup = null;
        if (secret.value === body.client_secret) secret.value = '';
        if (!active(currentUser)) return;
        if (attempt) {
          settings = saved;
          updateSettingsStatus(saved);
          if (attempt.popup.closed) throw new Error('Google 授权窗口已关闭。请重新发起授权。');
          const auth = await api(PATH + '/connect', 'POST', { version: saved.version, accept_screening: true });
          if (!active(currentUser)) return;
          const url = googleAuthorizationUrl(auth.authorization_url);
          if (attempt.popup.closed) throw new Error('Google 授权窗口已关闭。请重新发起授权。');
          try {
            attempt.popup.location.replace(url);
          } catch {
            throw new Error('未能在新窗口打开 Google 授权，请重试。');
          }
          lastPopup = attempt;
          assigned = true;
        } else {
          render(saved, agents, screeningAccepted).querySelector('button[value="save"]')?.focus();
          notify('Google Drive 设置已保存');
        }
      } catch (error) {
        if (!active(currentUser)) return;
        setBusy(false);
        if (attempt) connect.focus();
        notify(error.message, true);
      } finally {
        if (attempt && !assigned) {
          attempt.stopListening();
          attempt.popup.close();
        }
        setBusy(false);
      }
    });

    disconnect.addEventListener('click', async () => {
      if (busy || !window.confirm('断开 Google Drive，并清除白板中的连接和上传记录？')) return;
      const currentUser = user();
      setBusy(true);
      try {
        await api(PATH, 'DELETE', { version: settings.version });
        lastPopup?.stopListening();
        lastPopup = null;
        if (!active(currentUser)) return;
        await refresh();
        if (currentUser === user() && !target.closest('[hidden]')) {
          target.querySelector('button[value="connect"]')?.focus();
          notify('Google Drive 已断开');
        }
      } catch (error) {
        if (active(currentUser)) notify(error.message, true);
      } finally {
        setBusy(false);
      }
    });
    return form;
  }

  async function refresh() {
    const currentUser = user();
    const request = ++refreshRequest;
    const result = new URL(location.href).searchParams.get('drive_auth');
    if (knownResult(result)) signalOAuthReturn(result);
    if (!target.hasChildNodes()) target.textContent = '正在载入 Google Drive 设置…';
    const [settings, { accounts = [] }] = await Promise.all([api(PATH), loadAgents()]);
    if (request !== refreshRequest || currentUser !== user()) return;
    render(settings, accounts.filter(agent => agent.active));
    const url = new URL(location.href);
    if (!url.searchParams.has('drive_auth')) return;
    const currentResult = url.searchParams.get('drive_auth');
    url.searchParams.delete('drive_auth');
    history.replaceState(history.state, '', url);
    if (knownResult(currentResult)) showOAuthResult(currentResult, settings, true);
  }
  return { refresh };
}
