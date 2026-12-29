const statusElement = document.querySelector('#status');
const resultElement = document.querySelector('#result');
const profileForm = document.querySelector('#profile-form');
let credential;
let initialized = false;

// Calls the user service and throws on an error answer.
async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/api/v1/auth${path}`, {
    method,
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const data = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(data.error?.message || 'Request failed'), {
      status: response.status,
    });
  }

  return data;
}

// Sends the Google credential to the server and shows the result.
async function completeGoogleLogin(extra = {}) {
  try {
    statusElement.textContent = 'Verifying your Google identity…';

    const result = await api('/google', {
      method: 'POST',
      body: { credential, ...extra },
    });

    credential = undefined;
    profileForm.hidden = true;
    statusElement.textContent = result.message;
    resultElement.textContent = JSON.stringify(await api('/me'), null, 2);
  } catch (error) {
    statusElement.textContent = error.message;
    profileForm.hidden = error.status !== 422;
  }
}

// Gets a one-time value from the server and shows the Google button.
async function prepareGoogle() {
  if (initialized) return;
  try {
    const challenge = await api('/google/challenge');
    if (!window.google?.accounts?.id) {
      throw new Error('Google sign-in could not load. Check your browser network settings.');
    }

    google.accounts.id.initialize({
      client_id: challenge.clientId,
      nonce: challenge.nonce,
      auto_select: false,
      // Google calls this after the user picks an account.
      callback(response) {
        credential = response.credential;
        completeGoogleLogin();
      },
    });
    google.accounts.id.renderButton(document.querySelector('#google-button'), {
      theme: 'outline',
      size: 'large',
      text: 'continue_with',
    });
    initialized = true;
    statusElement.textContent = 'Choose your Google account to sign in or create an account.';
  } catch (error) {
    statusElement.textContent =
      error.status === 503
        ? 'Set GOOGLE_CLIENT_ID in backend/userservice/.env, then restart the server and reload this page.'
        : error.message;
  }
}

profileForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const fields = new FormData(profileForm);
  completeGoogleLogin({ firstName: fields.get('firstName'), lastName: fields.get('lastName') });
});

document.querySelector('#password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  try {
    const result = await api('/login', {
      method: 'POST',
      body: { email: fields.get('email'), password: fields.get('password') },
    });

    form.reset();
    resultElement.textContent = JSON.stringify(result.user, null, 2);
    statusElement.textContent = result.message;
  } catch (error) {
    statusElement.textContent = error.message;
  }
});

document.querySelector('#check-session').addEventListener('click', async () => {
  try {
    resultElement.textContent = JSON.stringify(await api('/me'), null, 2);
  } catch (error) {
    resultElement.textContent = error.message;
  }
});

document.querySelector('#logout').addEventListener('click', async () => {
  try {
    const result = await api('/logout', { method: 'POST' });
    window.google?.accounts?.id?.disableAutoSelect();
    resultElement.textContent = result.message;
  } catch (error) {
    resultElement.textContent = error.message;
  }
});

window.addEventListener('load', prepareGoogle);
