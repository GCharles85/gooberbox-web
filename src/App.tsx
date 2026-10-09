import { useEffect, useState } from 'react'
import './App.css'

type Me = { username: string | null; role: string | null }

function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [term, setTerm] = useState('')
  const [results, setResults] = useState<string[]>([])

  // Check current auth on load (reads the gb_auth cookie via the gateway).
  useEffect(() => {
    fetch('/api/auth/me', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setMe(d))
      .catch(() => {})
  }, [])

  async function login(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password }),
    })
    if (r.ok) setMe(await r.json())
    else setError((await r.json().catch(() => ({})))?.error ?? 'Login failed')
  }

  async function logout() {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
    setMe(null)
    setResults([])
  }

  // Live user search against the migrated C# endpoint (/api/users/search).
  useEffect(() => {
    if (!me || term.trim().length < 2) {
      setResults([])
      return
    }
    const id = setTimeout(() => {
      fetch(`/api/users/search?term=${encodeURIComponent(term.trim())}`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : []))
        .then((d) => setResults(Array.isArray(d) ? d : []))
        .catch(() => setResults([]))
    }, 250)
    return () => clearTimeout(id)
  }, [term, me])

  if (!me) {
    return (
      <main className="card">
        <h1>GooberBox</h1>
        <form onSubmit={login}>
          <input placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button type="submit">Log in</button>
        </form>
        {error && <p className="error">{error}</p>}
      </main>
    )
  }

  return (
    <main className="card">
      <header>
        <span>
          Signed in as <strong>{me.username}</strong>
        </span>
        <button onClick={logout}>Log out</button>
      </header>
      <h2>Find users</h2>
      <input
        placeholder="Search users (min 2 chars)…"
        value={term}
        onChange={(e) => setTerm(e.target.value)}
      />
      <ul>
        {results.map((u) => (
          <li key={u}>{u}</li>
        ))}
        {term.trim().length >= 2 && results.length === 0 && <li className="muted">No matches</li>}
      </ul>
    </main>
  )
}

export default App
