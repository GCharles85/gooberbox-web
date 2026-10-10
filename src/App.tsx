import { useEffect, useMemo, useState } from 'react'

type Me = { username: string | null; role: string | null }
type FeedItem = {
  fileId: string
  path: string
  likes: number
  uploadedBy: string | null
  likedByMe: boolean
}
type CommentItem = { id: number; content: string; username: string | null; createdAt: string }
type View = 'community' | 'login'

export default function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [view, setView] = useState<View>('community')

  // Legacy community.php sets this background on <body>; mirror it.
  useEffect(() => {
    document.body.style.backgroundImage = 'url(/assets/goober.jpg)'
    return () => {
      document.body.style.backgroundImage = ''
    }
  }, [])

  useEffect(() => {
    fetch('/api/auth/me', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setMe(d))
      .catch(() => {})
  }, [])

  async function logout() {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
    setMe(null)
    setView('community')
  }

  return (
    <>
      <Nav me={me} view={view} onNavigate={setView} onLogout={logout} />
      {view === 'login' ? (
        <Login
          onSuccess={(m) => {
            setMe(m)
            setView('community')
          }}
        />
      ) : (
        <Community me={me} />
      )}
    </>
  )
}

function Nav({
  me,
  view,
  onNavigate,
  onLogout,
}: {
  me: Me | null
  view: View
  onNavigate: (v: View) => void
  onLogout: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <nav>
      <div className="menu-toggle" onClick={() => setOpen((o) => !o)}>
        ☰
      </div>
      <ul className={open ? 'show' : ''}>
        {me?.username ? (
          <li>
            <span className="nav-link">Welcome, {me.username}!</span>
          </li>
        ) : (
          <li>
            <a
              href="#"
              className={view === 'login' ? 'active' : ''}
              onClick={(e) => {
                e.preventDefault()
                onNavigate('login')
              }}
            >
              Login
            </a>
          </li>
        )}
        <li>
          <a
            href="#"
            className={view === 'community' ? 'active' : ''}
            onClick={(e) => {
              e.preventDefault()
              onNavigate('community')
            }}
          >
            Community
          </a>
        </li>
        <li>
          <a href="#" onClick={(e) => e.preventDefault()}>
            Upload
          </a>
        </li>
        <li>
          <a href="#" onClick={(e) => e.preventDefault()}>
            Messages
          </a>
        </li>
        {me?.username && (
          <li>
            <a
              href="#"
              onClick={(e) => {
                e.preventDefault()
                onLogout()
              }}
            >
              Logout
            </a>
          </li>
        )}
      </ul>
    </nav>
  )
}

function Login({ onSuccess }: { onSuccess: (m: Me) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password }),
    })
    if (r.ok) onSuccess(await r.json())
    else setError((await r.json().catch(() => ({})))?.error ?? 'Login failed')
  }

  return (
    <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto' }}>
      <h2 style={{ textAlign: 'center' }}>Log in</h2>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 16 }}>
        <input placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
        <input
          type="password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button className="scroll-item-btn" type="submit">
          Log in
        </button>
        {error && <p style={{ color: '#c0392b' }}>{error}</p>}
      </form>
    </div>
  )
}

function Community({ me }: { me: Me | null }) {
  const [items, setItems] = useState<FeedItem[]>([])
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetch('/api/items', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: FeedItem[]) => setItems(Array.isArray(d) ? d : []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false))
  }, [])

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase()
    if (!f) return items
    return items.filter((i) => (i.uploadedBy ?? '').toLowerCase().includes(f))
  }, [items, filter])

  async function toggleLike(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/like`, {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (!r.ok) return
    const data = await r.json()
    setItems((prev) =>
      prev.map((it) =>
        it.fileId === item.fileId
          ? { ...it, likedByMe: data.action === 'liked', likes: data.newLikeCount }
          : it,
      ),
    )
  }

  return (
    <>
      <div className="conversations-community">
        <div className="search-container">
          <input
            type="text"
            id="userSearch"
            placeholder="Search posts by user..."
            style={{ fontSize: 16 }}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button id="searchBtn" style={{ marginLeft: 5 }}>
            Search
          </button>
        </div>
      </div>

      <div className="scroll-container">
        {loading && <p style={{ color: '#fff' }}>Loading…</p>}
        {!loading && shown.length === 0 && <p style={{ color: '#fff' }}>No posts yet.</p>}
        {shown.map((item) => (
          <FeedCard key={item.fileId} item={item} me={me} onToggleLike={toggleLike} />
        ))}
      </div>
    </>
  )
}

function FeedCard({
  item,
  me,
  onToggleLike,
}: {
  item: FeedItem
  me: Me | null
  onToggleLike: (item: FeedItem) => void
}) {
  const [showComments, setShowComments] = useState(false)
  return (
    <div className="scroll-item">
      <video controls width="100%" height="100%" style={{ objectFit: 'contain', flex: 1 }} preload="metadata">
        <source src={`/api/stream_video.php?path=${encodeURIComponent(item.path)}`} type="video/mp4" />
        Your browser does not support HTML5 video.
      </video>
      <br />
      <button
        className={`like-btn${item.likedByMe ? ' liked' : ''}`}
        onClick={() => onToggleLike(item)}
        disabled={!me?.username}
        title={me?.username ? '' : 'Please login to like'}
      >
        {me?.username ? (
          <>
            <span className="heart">{item.likedByMe ? '♥' : '♡'}</span>
            <span className="like-text">{item.likedByMe ? 'Liked' : 'Like'}</span>
            <span className="like-count">({item.likes})</span>
          </>
        ) : (
          <>
            <span>Please log in to like.</span>
            <span className="like-count">({item.likes})</span>
          </>
        )}
      </button>
      <a
        href="#"
        className="scroll-item-btn"
        style={{ flex: 1 }}
        onClick={(e) => {
          e.preventDefault()
          setShowComments((s) => !s)
        }}
      >
        {showComments ? 'Hide comments' : 'See what people think'}
      </a>
      {showComments && <CommentsPanel fileId={item.fileId} me={me} />}
    </div>
  )
}

function CommentsPanel({ fileId, me }: { fileId: string; me: Me | null }) {
  const [comments, setComments] = useState<CommentItem[]>([])
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [posting, setPosting] = useState(false)

  useEffect(() => {
    fetch(`/api/items/${encodeURIComponent(fileId)}/comments`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: CommentItem[]) => setComments(Array.isArray(d) ? d : []))
      .catch(() => setComments([]))
      .finally(() => setLoading(false))
  }, [fileId])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const content = text.trim()
    if (!content) return
    setPosting(true)
    try {
      const r = await fetch(`/api/items/${encodeURIComponent(fileId)}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ content }),
      })
      if (r.ok) {
        const data = await r.json()
        setComments((prev) => [...prev, data.comment])
        setText('')
      }
    } finally {
      setPosting(false)
    }
  }

  return (
    <div className="comments-panel">
      {loading && <p className="comment-muted">Loading comments…</p>}
      {!loading && comments.length === 0 && <p className="comment-muted">No comments yet.</p>}
      {comments.map((c) => (
        <div className="comment" key={c.id}>
          <span className="comment-user">{c.username ?? 'anon'}</span>
          <span className="comment-body">{c.content}</span>
        </div>
      ))}
      {me?.username ? (
        <form onSubmit={submit} className="comment-form">
          <input
            placeholder="Add a comment…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={posting}
          />
          <button type="submit" disabled={posting || !text.trim()}>
            Post
          </button>
        </form>
      ) : (
        <p className="comment-muted">Log in to comment.</p>
      )}
    </div>
  )
}
