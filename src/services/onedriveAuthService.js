const ONEDRIVE_SCOPES = ['Files.Read', 'User.Read', 'offline_access'];
const GRAPH_API = 'https://graph.microsoft.com/v1.0';

const createOAuthState = () => {
  const bytes = new Uint8Array(24);
  window.crypto.getRandomValues(bytes);
  return `onedrive:${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
};

export const initiate_onedrive_auth = () => {
  const clientId = import.meta.env.VITE_MICROSOFT_CLIENT_ID || '';
  if (!clientId) {
    throw new Error('Aplicação não configurada para conectar ao OneDrive. Configure VITE_MICROSOFT_CLIENT_ID.');
  }

  const state = createOAuthState();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${window.location.origin}/auth/outlook/callback`,
    response_type: 'code',
    response_mode: 'query',
    scope: ONEDRIVE_SCOPES.join(' '),
    prompt: 'select_account',
    state
  });
  const authUrl = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params}`;
  const popup = window.open(authUrl, 'onedrive-oauth', 'popup,width=600,height=720');

  if (!popup) {
    throw new Error('O navegador bloqueou a janela de autenticação. Permita pop-ups para este site.');
  }

  return new Promise((resolve, reject) => {
    let closeCheck;
    let timeout;
    const cleanup = () => {
      window.removeEventListener('message', handleMessage);
      window.clearInterval(closeCheck);
      window.clearTimeout(timeout);
    };
    const handleMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      const result = event.data;
      if (result?.type !== 'onedrive-auth-callback' || result.state !== state) return;

      cleanup();
      if (result.error) {
        reject(new Error(result.error));
      } else {
        resolve({ accessToken: result.accessToken, userInfo: result.userInfo });
      }
    };

    window.addEventListener('message', handleMessage);
    closeCheck = window.setInterval(() => {
      if (popup.closed) {
        cleanup();
        reject(new Error('A autenticação do OneDrive foi cancelada.'));
      }
    }, 500);
    timeout = window.setTimeout(() => {
      cleanup();
      if (!popup.closed) popup.close();
      reject(new Error('Tempo esgotado ao autenticar com a Microsoft.'));
    }, 5 * 60 * 1000);
  });
};

const graphRequest = async (accessToken, url) => {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (!response.ok) {
    let message = `Microsoft Graph retornou HTTP ${response.status}.`;
    try {
      const body = await response.json();
      message = body.error?.message || message;
    } catch {
      // Mantém a mensagem HTTP quando a resposta não contém JSON.
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  return response;
};

export const fetch_onedrive_user_info = async (accessToken) => {
  const response = await graphRequest(
    accessToken,
    `${GRAPH_API}/me?$select=id,displayName,mail,userPrincipalName`
  );
  return response.json();
};

export const fetch_onedrive_items = async (accessToken, folderId = null) => {
  const path = folderId
    ? `${GRAPH_API}/me/drive/items/${encodeURIComponent(folderId)}/children`
    : `${GRAPH_API}/me/drive/root/children`;
  const select = '$select=id,name,size,lastModifiedDateTime,file,folder';
  let nextUrl = `${path}?${select}&$top=200`;
  const items = [];

  while (nextUrl) {
    const response = await graphRequest(accessToken, nextUrl);
    const page = await response.json();
    items.push(...(page.value || []));
    nextUrl = page['@odata.nextLink'] || null;
  }

  return items.sort((a, b) => {
    if (a.folder && !b.folder) return -1;
    if (!a.folder && b.folder) return 1;
    return a.name.localeCompare(b.name);
  });
};

const toGraphShareId = (shareUrl) => {
  let url;
  try {
    url = new URL(shareUrl);
  } catch {
    throw new Error('Informe um link válido da planilha.');
  }

  const host = url.hostname.toLowerCase();
  const isOneDriveHost = host === '1drv.ms' || host === 'onedrive.live.com';
  const isSharePointHost = host.endsWith('.sharepoint.com');
  if (url.protocol !== 'https:' || (!isOneDriveHost && !isSharePointHost)) {
    throw new Error('Use um link HTTPS compartilhado do OneDrive ou SharePoint.');
  }

  const bytes = new TextEncoder().encode(url.href);
  let binary = '';
  bytes.forEach(byte => { binary += String.fromCharCode(byte); });
  const encodedUrl = btoa(binary)
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `u!${encodedUrl}`;
};

export const fetch_onedrive_shared_file = async (accessToken, shareUrl) => {
  const shareId = toGraphShareId(shareUrl);
  const response = await graphRequest(
    accessToken,
    `${GRAPH_API}/shares/${encodeURIComponent(shareId)}/driveItem?$select=id,name,file,folder,parentReference,webUrl`
  );
  const item = await response.json();

  if (item.folder || !item.file) {
    throw new Error('O link precisa apontar para um arquivo de planilha, não para uma pasta.');
  }
  if (!/\.(xlsx|xls|xlsm|xlsb|csv)$/i.test(item.name || '')) {
    throw new Error('O arquivo compartilhado não é uma planilha compatível.');
  }

  return {
    id: item.id,
    name: item.name,
    driveId: item.parentReference?.driveId || null,
    webUrl: item.webUrl || shareUrl
  };
};

export const fetch_onedrive_workbook = async (accessToken, fileId, driveId = null) => {
  const itemPath = driveId
    ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(fileId)}`
    : `/me/drive/items/${encodeURIComponent(fileId)}`;
  const response = await graphRequest(
    accessToken,
    `${GRAPH_API}${itemPath}/content`
  );
  return response.arrayBuffer();
};
