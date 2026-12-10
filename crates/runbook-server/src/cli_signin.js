(() => {
    let token = new URLSearchParams(window.location.hash.slice(1)).get('token');
    window.history.replaceState(null, '', window.location.pathname);
    document.addEventListener('DOMContentLoaded', () => {
        const button = document.getElementById('sign-in');
        const status = document.getElementById('status');
        const expired = () => {
            status.textContent = 'Link unavailable. Run runbook server signin-link on the server to get a fresh link.';
        };
        if (!token) {
            expired();
            return;
        }
        button.disabled = false;
        button.addEventListener('click', async () => {
            button.disabled = true;
            const body = JSON.stringify({token});
            token = null;
            try {
                const response = await fetch('/api/auth/sign-in/cli', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body,
                    cache: 'no-store',
                    redirect: 'error'
                });
                if (response.ok) {
                    window.location.replace('/sign-in?cli=1');
                    return;
                }
            } catch {
                // A failed exchange may have consumed the grant.
            }
            expired();
        }, {once: true});
    }, {once: true});
})();
