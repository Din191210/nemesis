import { useState } from 'preact/hooks';

interface LoginProps {
  onLoginSuccess: () => void;
}

export function Login({ onLoginSuccess }: LoginProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username, password }),
      });

      const text = await response.text();
      let data: any = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          // ignore parsing error
        }
      }

      if (!response.ok) {
        throw new Error(data.error || 'Username atau Password salah!');
      }

      onLoginSuccess();
    } catch (err: any) {
      setError(err.message || 'Gagal masuk ke sistem.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div class="login-container">
      <div class="login-card">
        <div class="login-header">
          <div class="login-logo">AUD</div>
          <div class="login-title">
            <h2>NEMESIS AUDIT</h2>
            <p>Silakan login untuk mengakses dashboard</p>
          </div>
        </div>

        {error && <div class="login-error">{error}</div>}

        <form onSubmit={handleSubmit} class="login-form">
          <div class="login-input-group">
            <label for="username">Username</label>
            <input
              id="username"
              type="text"
              value={username}
              onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
              placeholder="Masukkan username"
              required
              disabled={loading}
            />
          </div>

          <div class="login-input-group">
            <label for="password">Password</label>
            <input
              id="password"
              type="password"
              value={password}
              onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
              placeholder="Masukkan password"
              required
              disabled={loading}
            />
          </div>

          <button type="submit" class="login-btn" disabled={loading}>
            {loading ? 'Memproses...' : 'Masuk'}
          </button>
        </form>

        <div class="login-credits">
          <div class="login-credits-section">
            <div class="login-credits-label">Repositori Asli</div>
            <div class="login-credits-val">
              Diambil dari GitHub{' '}
              <a
                href="https://github.com/assai-id/nemesis"
                target="_blank"
                rel="noopener noreferrer"
              >
                assai-id/nemesis
              </a>
            </div>
          </div>
          <div class="login-credits-section">
            <div class="login-credits-label">Modifikasi & Fitur Baru</div>
            <div class="login-credits-val" style={{ fontSize: '11px', color: '#00d2ff' }}>
              Nemesis ini telah dimodifikasi dengan berbagai penambahan fitur oleh Ach Sirodjudin.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
