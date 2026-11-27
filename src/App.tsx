import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Link,
  NavLink,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useOutletContext,
  useParams,
  useSearchParams,
} from 'react-router-dom'

type Me = { username: string | null; role: string | null; email?: string | null }
type Convo = {
  conversationId: number
  participant: string
  lastMessageTime: string
  lastMessageId?: number
  lastSender?: string
}
type Msg = { messageId: number; content: string | null; sender: string; unixSeconds: number }
type FeedItem = {
  fileId: string
  path: string
  likes: number
  uploadedBy: string | null
  likedByMe: boolean
  savedByMe: boolean
  // Whether the viewer follows uploadedBy. Absent from an older API, in which case no follow button shows.
  authorFollowedByMe?: boolean
}
// A follow/unfollow made this session, by username. Lists are fetched once, so this is what keeps every
// button for an author (feed cards + the profile header) in step after a click. followers is the
// server's count from the last successful call; pending is true while a request is in flight.
type FollowEntry = { following: boolean; followers?: number; pending?: boolean }
type Relationship = 'none' | 'restrict' | 'block'
type ProfileView = {
  username: string
  followers: number
  following: number
  postCount: number
  totalLikes: number
  posts: FeedItem[]
  viewer: { followedByMe: boolean; relationship: Relationship; blockedMe: boolean }
}
type CommentItem = { id: number; content: string; username: string | null; createdAt: string }
type ReplyItem = { id: number; username: string | null; name: string | null; content: string; createdAt: string }
type GenStatus = 'idle' | 'working' | 'stopping' | 'done' | 'error'

// Shared state the layout owns and the routed views read via useOutletContext. It lives above the
// <Outlet> (not in each page) so an in-flight generation and the unread badge survive navigation.
type AppContext = {
  me: Me | null
  setMe: (m: Me | null) => void
  authLoading: boolean
  genStatus: GenStatus
  genMessage: string
  generate: (body: Record<string, unknown>) => void
  stopGenerate: () => void
  convos: Convo[]
  loadConvos: () => void
  unread: Set<number>
  markRead: (conversationId: number, lastMessageId: number) => void
  deleteAccount: () => void
  showToast: (msg: string) => void
  follows: Record<string, FollowEntry>
  setFollow: (username: string, follow: boolean) => void
  forgetFollow: (username: string) => void
}

// Canonical host for SEO tags. Apex (not www); the www→apex redirect is a CloudFront Function
// (see migration/seo-router-plan.md phase 3). Flip this one line if the canonical host ever changes.
const CANONICAL_ORIGIN = 'https://gooberboks.com'

// Per-route <head> metadata. React 19 hoists <title>/<meta>/<link> rendered anywhere into <head>,
// so each route can own its title, description, self-referential canonical, and (for private or
// not-found pages) a robots:noindex — which is what clears Search Console's "duplicate without
// user-selected canonical". Rendering them as JSX (not via an effect) also means a future
// prerender/SSG pass bakes them into the served HTML.
function Seo({ title, description, index = true }: { title: string; description: string; index?: boolean }) {
  const { pathname } = useLocation()
  // Self-referential canonical, query string stripped (so /login?next=… canonicalizes to /login).
  const canonical = CANONICAL_ORIGIN + pathname
  return (
    <>
      <title>{title}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={canonical} />
      {!index && <meta name="robots" content="noindex, nofollow" />}
    </>
  )
}

// The paths that have a scroll-restoring feed (community + following).
const FEED_PATHS = ['/', '/following']

// Scroll position saved when leaving a feed (community or following) for a user profile, so Back — or
// clicking that feed's nav — returns the viewer to the same row. Tagged with the feed path so each feed
// only restores its own position. Module-level so it survives SPA route changes (resets on full reload,
// which is fine). AppLayout discards it on any detour that isn't a profile or that same feed; the feed
// restores it on mount and clears it. Null = nothing to restore.
let savedFeedScroll: { path: string; y: number } | null = null

// Restore (once, after the feed loads) the scroll position saved for `path`, then clear it so a later
// fresh visit starts at the top. Two rAFs let the grid lay out first. Shared by Community and Following.
function useFeedScrollRestore(path: string, loading: boolean) {
  useEffect(() => {
    if (loading || savedFeedScroll?.path !== path) return
    const y = savedFeedScroll.y
    savedFeedScroll = null
    requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)))
  }, [loading, path])
}

// A username rendered as a link to their public profile (/u/:username), or to /profile when it's you.
// Clicking from a feed captures that feed's current scroll so returning lands on the same row.
function AuthorLink({ username, me }: { username: string | null; me: Me | null }) {
  const location = useLocation()
  if (!username) return <>anon</>
  const isMe = me?.username === username
  const to = isMe ? '/profile' : `/u/${encodeURIComponent(username)}`
  return (
    <Link
      to={to}
      className="author-link"
      onClick={() => {
        const p = location.pathname
        if (FEED_PATHS.includes(p)) savedFeedScroll = { path: p, y: window.scrollY }
      }}
    >
      {username}
    </Link>
  )
}

// Follow/Following button beside a post's author. `serverFollowing` is what the list was fetched with;
// a click made this session (AppContext.follows) takes precedence so every card for the author agrees.
// Clicking "Follow" follows, clicking "Following" unfollows — same as the button on profile pages.
function FollowButton({ username, serverFollowing }: { username: string; serverFollowing: boolean }) {
  const { follows, setFollow } = useOutletContext<AppContext>()
  const entry = follows[username]
  const following = entry?.following ?? serverFollowing
  return (
    <button
      type="button"
      className={`follow-btn${following ? ' active' : ''}`}
      disabled={!!entry?.pending}
      aria-pressed={following}
      aria-label={`${following ? 'Unfollow' : 'Follow'} ${username}`}
      onClick={() => setFollow(username, !following)}
    >
      {following ? 'Following' : 'Follow'}
    </button>
  )
}

// The clickable follower/following counts plus the list overlay that covers the profile header card.
// Shared by your own profile and other users' profiles. Must be rendered inside a position:relative
// `.profile-header` so the overlay (position:absolute; inset:0) covers that card.
function FollowCounts({ username, followers, following }: { username: string; followers: number; following: number }) {
  const [tab, setTab] = useState<'followers' | 'following' | null>(null)
  const [list, setList] = useState<string[] | null>(null)

  useEffect(() => {
    if (!tab) return
    setList(null)
    let active = true
    fetch(`/api/users/${encodeURIComponent(username)}/${tab}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: string[]) => active && setList(Array.isArray(d) ? d : []))
      .catch(() => active && setList([]))
    return () => {
      active = false
    }
  }, [tab, username])

  return (
    <>
      <div className="follow-counts">
        <button type="button" className="follow-count" onClick={() => setTab('followers')}>
          <span className="stat-num">{followers}</span> {followers === 1 ? 'follower' : 'followers'}
        </button>
        <button type="button" className="follow-count" onClick={() => setTab('following')}>
          <span className="stat-num">{following}</span> following
        </button>
      </div>
      {tab && (
        <div className="follow-overlay">
          <div className="follow-overlay-tabs">
            <button type="button" className={`fo-tab${tab === 'followers' ? ' active' : ''}`} onClick={() => setTab('followers')}>
              {followers} Followers
            </button>
            <button type="button" className={`fo-tab${tab === 'following' ? ' active' : ''}`} onClick={() => setTab('following')}>
              {following} Following
            </button>
            <button type="button" className="follow-overlay-close" aria-label="Close list" onClick={() => setTab(null)}>×</button>
          </div>
          <div className="follow-overlay-list">
            {list === null && <p className="comment-muted">Loading…</p>}
            {list !== null && list.length === 0 && (
              <p className="comment-muted">{tab === 'followers' ? 'No followers yet.' : 'Not following anyone yet.'}</p>
            )}
            {list?.map((u) => (
              <Link key={u} to={`/u/${encodeURIComponent(u)}`} className="follow-overlay-row" onClick={() => setTab(null)}>
                {u}
              </Link>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

// Route table. The SPA already serves index.html for any path (CloudFront fallback), so these
// client routes make deep links, refresh, and Back/Forward work.
export default function App() {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<CommunityRoute />} />
        <Route path="login" element={<LoginRoute />} />
        <Route path="reset" element={<ResetPasswordRoute />} />
        <Route path="p/:fileId" element={<PostRoute />} />
        <Route path="u/:username" element={<UserProfileRoute />} />
        <Route element={<RequireAuth />}>
          <Route path="following" element={<FollowingRoute />} />
          <Route path="generate" element={<GenerateRoute />} />
          <Route path="messages" element={<MessagesRoute />} />
          <Route path="profile" element={<ProfileRoute />} />
          <Route path="saved" element={<SavedRoute />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  )
}

function AppLayout() {
  const navigate = useNavigate()
  const location = useLocation()
  const [me, setMe] = useState<Me | null>(null)
  // True until /api/auth/me resolves, so a logged-in user deep-linking a protected route isn't
  // bounced to /login before the auth check finishes (RequireAuth waits on this).
  const [authLoading, setAuthLoading] = useState(true)
  // Generation state lives here (not in <Generate>) so it survives navigating away and back — and,
  // via a jobId in localStorage + polling, a full page reload too (see migration/video-generation.md).
  const [genStatus, setGenStatus] = useState<GenStatus>('idle')
  const [genMessage, setGenMessage] = useState('')
  const pollRef = useRef<number | null>(null)
  const jobRef = useRef<string | null>(null)
  // In-flight generation is tracked per account (a shared browser can host several), keyed by username,
  // so each user resumes only their own job and logging in as someone else doesn't clobber it.
  const genKey = me?.username ? `gb_gen:${me.username}` : null
  // Conversations live here so the nav can show an unread badge even when the Messages page is closed.
  const [convos, setConvos] = useState<Convo[]>([])
  const [seenBump, setSeenBump] = useState(0)
  const [toast, setToast] = useState('')
  const toastRef = useRef<number | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastRef.current) clearTimeout(toastRef.current)
    toastRef.current = window.setTimeout(() => setToast(''), 3000)
  }, [])

  // Follow state changed this session (see FollowEntry), tagged with the account that made it. A
  // different account reads an empty map, so one user's clicks never show on another's buttons.
  const viewerName = me?.username ?? null
  const [followState, setFollowState] = useState<{ owner: string | null; map: Record<string, FollowEntry> }>({
    owner: null,
    map: {},
  })
  const follows = useMemo(
    () => (followState.owner === viewerName ? followState.map : {}),
    [followState, viewerName],
  )
  const pendingFollows = useRef(new Set<string>())
  const setFollows = useCallback(
    (update: (s: Record<string, FollowEntry>) => Record<string, FollowEntry>) =>
      setFollowState((st) => {
        const current = st.owner === viewerName ? st.map : {}
        const map = update(current)
        return map === st.map && st.owner === viewerName ? st : { owner: viewerName, map }
      }),
    [viewerName],
  )

  // Follow (PUT) or unfollow (DELETE) — the action the button showed, never a server-side toggle, so a
  // stale button can't flip the wrong way. Optimistic: flips at once, reverts if the call fails. One
  // request per author at a time, so a double-click sends one.
  const setFollow = useCallback(
    async (username: string, follow: boolean) => {
      if (pendingFollows.current.has(username)) return
      pendingFollows.current.add(username)
      setFollows((s) => ({ ...s, [username]: { ...s[username], following: follow, pending: true } }))
      let next: FollowEntry = { following: !follow }
      try {
        const r = await fetch(`/api/users/${encodeURIComponent(username)}/follow`, {
          method: follow ? 'PUT' : 'DELETE',
          credentials: 'same-origin',
        })
        if (r.ok) {
          const d = await r.json()
          next = { following: d.following, followers: d.followers }
        } else {
          showToast(r.status === 403 ? "You can't follow this user." : 'Something went wrong. Try again.')
        }
      } catch {
        showToast('Something went wrong. Try again.')
      } finally {
        pendingFollows.current.delete(username)
        setFollows((s) => ({ ...s, [username]: { ...s[username], ...next, pending: false } }))
      }
    },
    [showToast, setFollows],
  )

  // Drop the session override for one user once fresher server data has been loaded for them.
  const forgetFollow = useCallback((username: string) => {
    setFollows((s) => {
      if (!(username in s) || s[username].pending) return s
      const rest = { ...s }
      delete rest[username]
      return rest
    })
  }, [setFollows])

  useEffect(() => {
    fetch('/api/auth/me', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setMe(d))
      .catch(() => {})
      .finally(() => setAuthLoading(false))
  }, [])

  // Discard the saved feed scroll as soon as the viewer goes anywhere that isn't a user profile or the
  // same feed it was saved from — so a straight Back from a profile (or clicking that feed's nav)
  // restores the row, but a detour elsewhere (Messages, the other feed, etc.) does not.
  useEffect(() => {
    const p = location.pathname
    if (savedFeedScroll && !p.startsWith('/u/') && p !== savedFeedScroll.path) savedFeedScroll = null
  }, [location.pathname])

  async function logout() {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
    // Reset the generation UI, but keep the job record so YOU can resume it after logging back in.
    // The resume is scoped to the matching username, so a different account won't see it.
    stopPoll()
    setGenStatus('idle')
    setGenMessage('')
    setMe(null)
    navigate('/')
    showToast('Logged out.')
  }

  async function deleteAccount() {
    if (!confirm('Delete your account? This permanently removes your posts, comments, and messages.')) return
    const r = await fetch('/api/users/me', { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) {
      stopPoll()
      if (genKey) localStorage.removeItem(genKey)
      setGenStatus('idle')
      setGenMessage('')
      setMe(null)
      navigate('/')
      alert('Account deleted.')
    } else {
      alert('Failed to delete account.')
    }
  }

  const stopPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  // Poll a job's status; drives the on-screen state. Source of truth for completion (survives reload).
  const startPoll = useCallback(
    (jobId: string, startedAt: number, storageKey: string | null) => {
      jobRef.current = jobId
      stopPoll()
      const clearRecord = () => {
        if (storageKey) localStorage.removeItem(storageKey)
      }
      pollRef.current = window.setInterval(async () => {
        try {
          const r = await fetch(`/api/generate/jobs/${jobId}`, { credentials: 'same-origin' })
          const d = await r.json().catch(() => ({ status: 'unknown' }))
          if (d.status === 'done') {
            setGenStatus('done')
            setGenMessage('Saved to the community feed.')
            clearRecord()
            stopPoll()
            showToast('Your video is in the community feed.')
          } else if (d.status === 'error') {
            setGenStatus('error')
            setGenMessage(d.error ?? 'Generation failed')
            clearRecord()
            stopPoll()
            showToast(d.error ?? 'Generation failed.')
          } else if (d.status === 'canceled') {
            setGenStatus('idle')
            setGenMessage('')
            clearRecord()
            stopPoll()
            showToast('Generation stopped.')
          } else if (d.status === 'unknown' && Date.now() - startedAt > 20000) {
            // No record after the grace window — the server likely restarted.
            setGenStatus('error')
            setGenMessage('Generation status unknown (the server may have restarted). Check the community feed.')
            clearRecord()
            stopPoll()
            showToast('Generation status unknown. Check the community feed.')
          }
          // running / stopping / 'unknown' within the grace window: keep polling.
        } catch {
          /* transient — keep polling */
        }
      }, 3000)
    },
    [stopPoll, showToast],
  )

  // Resume a generation started before a reload — reads only the current account's key.
  useEffect(() => {
    if (!genKey) return
    const raw = localStorage.getItem(genKey)
    if (!raw) return
    try {
      const { jobId, startedAt } = JSON.parse(raw)
      if (jobId) {
        setGenStatus('working')
        startPoll(jobId, startedAt ?? Date.now(), genKey)
      }
    } catch {
      localStorage.removeItem(genKey)
    }
  }, [genKey, startPoll])

  function generate(body: Record<string, unknown>) {
    if (!genKey) return
    const jobId = crypto.randomUUID()
    const startedAt = Date.now()
    localStorage.setItem(genKey, JSON.stringify({ jobId, startedAt }))
    setGenStatus('working')
    setGenMessage('')
    startPoll(jobId, startedAt, genKey)
    // Fire the generation; the server runs it independent of this connection. Polling is the source of
    // truth for a running job — but a pre-flight rejection (e.g. the prompt is flagged) comes back
    // immediately as a non-OK response, so surface that and stop polling a job that never started.
    fetch('/api/generate/video', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ ...body, jobId, save: true }),
    })
      .then(async (r) => {
        if (r.ok) return
        const d = await r.json().catch(() => ({}))
        stopPoll()
        if (genKey) localStorage.removeItem(genKey)
        setGenStatus('error')
        setGenMessage(d?.error ?? 'Could not start generation.')
      })
      .catch(() => {})
  }

  async function stopGenerate() {
    const jobId = jobRef.current
    // Show "stopping" immediately, but let the poll flip us to idle when the server reports the job
    // canceled — so the UI is driven by the actual job state (not a possibly-stale local update).
    setGenStatus('stopping')
    setGenMessage('Stopping…')
    if (jobId) {
      try {
        await fetch(`/api/generate/jobs/${jobId}/stop`, { method: 'POST', credentials: 'same-origin' })
      } catch {
        /* best effort */
      }
    }
  }

  // Conversations + unread tracking (last-seen message id per conversation, in localStorage).
  const loadConvos = useCallback(() => {
    fetch('/api/conversations', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: Convo[]) => setConvos(Array.isArray(d) ? d : []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!me?.username) {
      setConvos([])
      return
    }
    loadConvos()
    const id = window.setInterval(loadConvos, 15000)
    return () => clearInterval(id)
  }, [me, loadConvos])

  // Read-state is per account (same browser can host multiple accounts), so key it by username.
  const seenKey = me?.username ? `gb_seen:${me.username}` : null

  // A conversation is unread if its latest message is from the other person and newer than last seen.
  const unread = useMemo(() => {
    void seenBump // recompute when seen changes
    let seen: Record<string, number> = {}
    try {
      seen = seenKey ? JSON.parse(localStorage.getItem(seenKey) ?? '{}') : {}
    } catch {
      seen = {}
    }
    const set = new Set<number>()
    for (const c of convos) {
      if (c.lastSender && c.lastSender !== me?.username && (c.lastMessageId ?? 0) > (seen[c.conversationId] ?? 0)) {
        set.add(c.conversationId)
      }
    }
    return set
  }, [convos, me, seenBump, seenKey])

  const markRead = useCallback(
    (conversationId: number, lastMessageId: number) => {
      if (!seenKey) return
      try {
        const seen: Record<string, number> = JSON.parse(localStorage.getItem(seenKey) ?? '{}')
        if ((seen[conversationId] ?? 0) < lastMessageId) {
          seen[conversationId] = lastMessageId
          localStorage.setItem(seenKey, JSON.stringify(seen))
          setSeenBump((b) => b + 1)
        }
      } catch {
        /* ignore */
      }
    },
    [seenKey],
  )

  const ctx: AppContext = {
    me,
    setMe,
    authLoading,
    genStatus,
    genMessage,
    generate,
    stopGenerate,
    convos,
    loadConvos,
    unread,
    markRead,
    deleteAccount,
    showToast,
    follows,
    setFollow,
    forgetFollow,
  }

  return (
    <>
      <Nav me={me} onLogout={logout} hasUnread={unread.size > 0} />
      <Outlet context={ctx} />
      {toast && <div className="toast">{toast}</div>}
    </>
  )
}

// --- Route wrappers: pull shared state off the outlet context and hand it to the view components,
// which keep their existing prop-based signatures. ---

function CommunityRoute() {
  const { me } = useOutletContext<AppContext>()
  return (
    <>
      <Seo
        title="GooberBox: AI videos & community"
        description="Generate surreal AI videos from a text prompt and share them with the GooberBox community."
      />
      <Community me={me} />
    </>
  )
}

function FollowingRoute() {
  const { me } = useOutletContext<AppContext>()
  return (
    <>
      <Seo title="Following · GooberBox" description="Posts from people you follow on GooberBox." index={false} />
      <Following me={me} />
    </>
  )
}

function LoginRoute() {
  const { me, setMe } = useOutletContext<AppContext>()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const next = params.get('next') || '/'
  // Already logged in (e.g. navigated to /login by hand) → go where they were headed.
  useEffect(() => {
    if (me?.username) navigate(next, { replace: true })
  }, [me, next, navigate])
  return (
    <>
      <Seo
        title="Log in · GooberBox"
        description="Log in or create a GooberBox account to generate and share AI videos."
      />
      <Login
        onSuccess={(m) => {
          setMe(m)
          navigate(next, { replace: true })
        }}
      />
    </>
  )
}

function GenerateRoute() {
  const { me, genStatus, genMessage, generate, stopGenerate } = useOutletContext<AppContext>()
  const navigate = useNavigate()
  return (
    <>
      <Seo title="Generate a video · GooberBox" description="Create an AI video from a text prompt." index={false} />
      <Generate
        me={me}
        status={genStatus}
        message={genMessage}
        onGenerate={generate}
        onStop={stopGenerate}
        onDone={() => navigate('/')}
      />
    </>
  )
}

function MessagesRoute() {
  const { me, convos, loadConvos, unread, markRead } = useOutletContext<AppContext>()
  return (
    <>
      <Seo title="Messages · GooberBox" description="Your GooberBox conversations." index={false} />
      <Messages me={me} convos={convos} reloadConvos={loadConvos} unread={unread} onRead={markRead} />
    </>
  )
}

function ProfileRoute() {
  const { me, deleteAccount, setMe } = useOutletContext<AppContext>()
  return (
    <>
      <Seo title="Your profile · GooberBox" description="Your GooberBox posts and stats." index={false} />
      <Profile me={me} onDeleteAccount={deleteAccount} setMe={setMe} />
    </>
  )
}

function SavedRoute() {
  const { me } = useOutletContext<AppContext>()
  return (
    <>
      <Seo title="Saved posts · GooberBox" description="Posts you've bookmarked on GooberBox." index={false} />
      <Saved me={me} />
    </>
  )
}

function PostRoute() {
  const { me } = useOutletContext<AppContext>()
  return <Post me={me} />
}

function UserProfileRoute() {
  const { me, showToast } = useOutletContext<AppContext>()
  return <UserProfile me={me} showToast={showToast} />
}

function ResetPasswordRoute() {
  const { showToast } = useOutletContext<AppContext>()
  return (
    <>
      <Seo title="Reset password · GooberBox" description="Choose a new GooberBox password." index={false} />
      <ResetPassword showToast={showToast} />
    </>
  )
}

// Gate for /generate, /messages, /profile. Waits for the auth check, then redirects anonymous
// users to /login?next=<path> so they land back here after signing in.
function RequireAuth() {
  const ctx = useOutletContext<AppContext>()
  const location = useLocation()
  if (ctx.authLoading) {
    return (
      <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto', padding: 16 }}>
        <p className="comment-muted">Loading…</p>
      </div>
    )
  }
  if (!ctx.me?.username) {
    return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />
  }
  return <Outlet context={ctx} />
}

function NotFound() {
  return (
    <div
      className="conversations-community"
      style={{ maxWidth: 420, margin: '2rem auto', padding: 16, textAlign: 'center' }}
    >
      <Seo title="Page not found · GooberBox" description="That page doesn’t exist." index={false} />
      <h2>Page not found</h2>
      <p className="comment-muted">That page doesn’t exist.</p>
      <p>
        <Link to="/">Back to the community</Link>
      </p>
    </div>
  )
}

function Nav({ me, onLogout, hasUnread }: { me: Me | null; onLogout: () => void; hasUnread: boolean }) {
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  const cls = ({ isActive }: { isActive: boolean }) => (isActive ? 'active' : '')
  return (
    <nav>
      <Link className="brand" to="/" onClick={close}>
        <img className="brand-logo" src="/assets/goober.jpg" alt="" />
        <span className="brand-name">GooberBox</span>
      </Link>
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
            <NavLink to="/login" className={cls} onClick={close}>
              Login
            </NavLink>
          </li>
        )}
        <li>
          <NavLink to="/" end className={cls} onClick={close}>
            Community
          </NavLink>
        </li>
        {me?.username && (
          <li>
            <NavLink to="/following" className={cls} onClick={close}>
              Following
            </NavLink>
          </li>
        )}
        <li>
          <NavLink to="/generate" className={cls} onClick={close}>
            Generate
          </NavLink>
        </li>
        <li>
          <NavLink to="/messages" className={cls} onClick={close}>
            Messages
            {me?.username && hasUnread && <span className="unread-dot" title="New messages" />}
          </NavLink>
        </li>
        {me?.username && (
          <li>
            <NavLink to="/profile" className={cls} onClick={close}>
              Profile
            </NavLink>
          </li>
        )}
        {me?.username && (
          <li>
            <a
              href="#"
              onClick={(e) => {
                e.preventDefault()
                close()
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

// Strong-password rules. These ASCII regexes are the canonical spec — the API's ValidatePassword
// (AuthController.cs) matches them exactly (ASCII [a-z]/[A-Z]/[0-9], symbol = [^A-Za-z0-9]), so the
// checklist and the server never disagree, even on non-ASCII input. Shown as a live checklist on the
// register form and used to gate its submit; the API re-checks, so this is UX, not the boundary.
function passwordChecks(pw: string): { label: string; ok: boolean }[] {
  return [
    { label: 'At least 8 characters', ok: pw.length >= 8 },
    { label: 'A lowercase letter', ok: /[a-z]/.test(pw) },
    { label: 'An uppercase letter', ok: /[A-Z]/.test(pw) },
    { label: 'A number', ok: /[0-9]/.test(pw) },
    { label: 'A symbol', ok: /[^A-Za-z0-9]/.test(pw) },
    { label: 'No character twice in a row', ok: pw.length > 0 && !/(.)\1/.test(pw) },
  ]
}

function Login({ onSuccess }: { onSuccess: (m: Me) => void }) {
  // Mode lives in the URL (?mode=register|forgot), not component state, so the browser Back button
  // returns to the login form instead of skipping past /login to wherever the user came from.
  const [params, setParams] = useSearchParams()
  const rawMode = params.get('mode')
  const mode: 'login' | 'register' | 'forgot' =
    rawMode === 'register' || rawMode === 'forgot' ? rawMode : 'login'
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState('')
  const [identifier, setIdentifier] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [forgotSent, setForgotSent] = useState(false)

  const isRegister = mode === 'register'
  const checks = passwordChecks(password)
  const strong = checks.every((c) => c.ok)

  // Switch mode by pushing a history entry (keeping ?next=), so Back pops it off and lands on the
  // login form. Removing ?mode returns to login.
  function switchMode(m: 'login' | 'register' | 'forgot') {
    setParams((prev) => {
      const p = new URLSearchParams(prev)
      if (m === 'login') p.delete('mode')
      else p.set('mode', m)
      return p
    })
  }

  // Clear transient UI (errors, the "sent" confirmation) whenever the mode changes — covers both the
  // in-page links and the Back/Forward buttons.
  useEffect(() => {
    setError('')
    setForgotSent(false)
  }, [mode])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (mode === 'forgot') {
      if (!identifier.trim()) return
      setBusy(true)
      try {
        await fetch('/api/auth/forgot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ identifier: identifier.trim() }),
        })
      } catch {
        /* ignore — the confirmation is the same either way */
      } finally {
        setBusy(false)
        setForgotSent(true)
      }
      return
    }
    if (!username.trim() || !password) return
    if (isRegister && !strong) return
    setBusy(true)
    try {
      const r = await fetch(isRegister ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(
          isRegister
            ? { username: username.trim(), password, email: email.trim() || undefined }
            : { username: username.trim(), password },
        ),
      })
      if (r.ok) onSuccess(await r.json())
      else {
        setError((await r.json().catch(() => ({})))?.error ?? (isRegister ? 'Registration failed' : 'Login failed'))
      }
    } catch {
      setError('Network error')
    } finally {
      setBusy(false)
    }
  }

  if (mode === 'forgot') {
    return (
      <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto' }}>
        <h2 style={{ textAlign: 'center' }}>Reset password</h2>
        {forgotSent ? (
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p style={{ margin: 0 }}>
              If an account matches that username or email and has an email on file, a reset link is on its
              way. It expires in 10 minutes. Check your spam folder if it&apos;s not in your inbox.
            </p>
            <p style={{ textAlign: 'center', margin: 0 }}>
              <a href="#" onClick={(e) => { e.preventDefault(); switchMode('login') }}>Back to log in</a>
            </p>
          </div>
        ) : (
          <>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 16 }}>
              <input
                placeholder="Username or email"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                autoComplete="username"
                disabled={busy}
              />
              <button type="submit" disabled={busy || !identifier.trim()}>Send reset link</button>
              {error && <p style={{ color: 'var(--accent-2)' }}>{error}</p>}
            </form>
            <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 14 }}>
              <a href="#" onClick={(e) => { e.preventDefault(); switchMode('login') }}>Back to log in</a>
            </p>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto' }}>
      <h2 style={{ textAlign: 'center' }}>{isRegister ? 'Create account' : 'Log in'}</h2>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 16 }}>
        <input
          placeholder="Username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="username"
          disabled={busy}
        />
        <input
          type="password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete={isRegister ? 'new-password' : 'current-password'}
          disabled={busy}
        />
        {isRegister && (
          <>
            <input
              type="email"
              placeholder="Email (optional)"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              disabled={busy}
            />
            <p className="comment-muted" style={{ margin: '-2px 0 0', fontSize: 13 }}>
              Optional. We only use it to reset your password. Without it, you can&apos;t recover your account.
            </p>
          </>
        )}
        {isRegister && (
          <ul className="pw-rules">
            {checks.map((c) => (
              <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
                <span className="pw-mark">{c.ok ? '✓' : '○'}</span> {c.label}
              </li>
            ))}
          </ul>
        )}
        <button type="submit" disabled={busy || !username.trim() || !password || (isRegister && !strong)}>
          {isRegister ? 'Create account' : 'Log in'}
        </button>
        {error && <p style={{ color: 'var(--accent-2)' }}>{error}</p>}
      </form>
      {!isRegister && (
        <p style={{ textAlign: 'center', margin: '0 0 4px' }}>
          <a href="#" onClick={(e) => { e.preventDefault(); switchMode('forgot') }}>Forgot password?</a>
        </p>
      )}
      <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 14 }}>
        {isRegister ? 'Already have an account? ' : 'New here? '}
        <a href="#" onClick={(e) => { e.preventDefault(); switchMode(isRegister ? 'login' : 'register') }}>
          {isRegister ? 'Log in' : 'Create an account'}
        </a>
      </p>
    </div>
  )
}

// /reset?token=… — set a new password from an emailed reset link. On success, send the user to the
// login page with a toast (no auto-login).
function ResetPassword({ showToast }: { showToast: (msg: string) => void }) {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const token = params.get('token') ?? ''
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const checks = passwordChecks(password)
  const strong = checks.every((c) => c.ok)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!strong) return
    setBusy(true)
    setError('')
    try {
      const r = await fetch('/api/auth/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token, password }),
      })
      if (r.ok) {
        showToast('Password reset. Please log in.')
        navigate('/login', { replace: true })
      } else {
        setError((await r.json().catch(() => ({})))?.error ?? 'Could not reset your password.')
      }
    } catch {
      setError('Network error. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  if (!token) {
    return (
      <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto', padding: 16 }}>
        <h2 style={{ textAlign: 'center' }}>Reset password</h2>
        <p>This reset link is missing its token. Request a new one from the login page.</p>
        <p style={{ textAlign: 'center' }}><Link to="/login">Back to log in</Link></p>
      </div>
    )
  }

  return (
    <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto' }}>
      <h2 style={{ textAlign: 'center' }}>Choose a new password</h2>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 16 }}>
        <input
          type="password"
          placeholder="New password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          disabled={busy}
          autoFocus
        />
        <ul className="pw-rules">
          {checks.map((c) => (
            <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
              <span className="pw-mark">{c.ok ? '✓' : '○'}</span> {c.label}
            </li>
          ))}
        </ul>
        <button type="submit" disabled={busy || !strong}>Reset password</button>
        {error && <p style={{ color: 'var(--accent-2)' }}>{error}</p>}
      </form>
      <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 14 }}>
        <Link to="/login">Back to log in</Link>
      </p>
    </div>
  )
}

function Community({ me }: { me: Me | null }) {
  const [items, setItems] = useState<FeedItem[]>([])
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(true)
  const [suggestions, setSuggestions] = useState<string[]>([])

  // Reload the feed on auth change too (login/logout/account-delete), so e.g. a just-deleted
  // account's posts disappear without a manual reload, and likedByMe reflects the current user.
  useEffect(() => {
    fetch('/api/items', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: FeedItem[]) => setItems(Array.isArray(d) ? d : []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false))
  }, [me])

  // Username autocomplete via the migrated search_users endpoint (auth required).
  useEffect(() => {
    const term = filter.trim()
    if (term.length < 2) {
      setSuggestions([])
      return
    }
    const id = setTimeout(() => {
      fetch(`/api/users/search?term=${encodeURIComponent(term)}`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : []))
        .then((d: string[]) => setSuggestions(Array.isArray(d) ? d : []))
        .catch(() => setSuggestions([]))
    }, 250)
    return () => clearTimeout(id)
  }, [filter])

  // Restore the feed scroll position saved when the viewer opened a profile (browser Back or the
  // Community nav both remount this component).
  useFeedScrollRestore('/', loading)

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

  async function toggleSave(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/save`, {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (!r.ok) return
    const data = await r.json()
    setItems((prev) =>
      prev.map((it) => (it.fileId === item.fileId ? { ...it, savedByMe: data.action === 'saved' } : it)),
    )
  }

  async function deletePost(item: FeedItem) {
    if (!confirm('Delete this post? This cannot be undone.')) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    })
    if (r.ok) setItems((prev) => prev.filter((it) => it.fileId !== item.fileId))
    else alert('Failed to delete post.')
  }

  // Drop a post from the feed locally (e.g. its video no longer exists) — no server call.
  function dropItem(fileId: string) {
    setItems((prev) => prev.filter((it) => it.fileId !== fileId))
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
          {filter && (
            <button id="searchBtn" style={{ marginLeft: 5 }} onClick={() => setFilter('')}>
              Clear
            </button>
          )}
        </div>
        <div className="search-results">
          {suggestions.map((u) => (
            <div
              key={u}
              className="user-result"
              onClick={() => {
                setFilter(u)
                setSuggestions([])
              }}
            >
              {u}
            </div>
          ))}
        </div>
      </div>

      <div className="scroll-container">
        {loading && <p>Loading…</p>}
        {!loading && shown.length === 0 && <p>No posts yet.</p>}
        {shown.map((item) => (
          <FeedCard key={item.fileId} item={item} me={me} onToggleLike={toggleLike} onToggleSave={toggleSave} onDelete={deletePost} onRemove={dropItem} />
        ))}
      </div>
    </>
  )
}

// The "Following" feed: only posts by people the current user follows, newest first. Reuses FeedCard and
// the same like/save/delete handlers as the community feed, minus the user search.
function Following({ me }: { me: Me | null }) {
  const [items, setItems] = useState<FeedItem[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!me?.username) return
    setLoading(true)
    fetch('/api/items/following', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: FeedItem[]) => setItems(Array.isArray(d) ? d : []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false))
  }, [me])

  // Same scroll restoration as the community feed, but for the /following position.
  useFeedScrollRestore('/following', loading)

  async function toggleLike(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/like`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setItems((prev) =>
      prev.map((it) => (it.fileId === item.fileId ? { ...it, likedByMe: data.action === 'liked', likes: data.newLikeCount } : it)),
    )
  }

  async function toggleSave(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/save`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setItems((prev) => prev.map((it) => (it.fileId === item.fileId ? { ...it, savedByMe: data.action === 'saved' } : it)))
  }

  async function deletePost(item: FeedItem) {
    if (!confirm('Delete this post? This cannot be undone.')) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) setItems((prev) => prev.filter((it) => it.fileId !== item.fileId))
    else alert('Failed to delete post.')
  }

  function dropItem(fileId: string) {
    setItems((prev) => prev.filter((it) => it.fileId !== fileId))
  }

  return (
    <div className="scroll-container">
      {loading && <p>Loading…</p>}
      {!loading && items.length === 0 && (
        <p>No posts yet from people you follow. <Link to="/">Find people in the community</Link>.</p>
      )}
      {items.map((item) => (
        <FeedCard key={item.fileId} item={item} me={me} onToggleLike={toggleLike} onToggleSave={toggleSave} onDelete={deletePost} onRemove={dropItem} />
      ))}
    </div>
  )
}

// Posts encode their creation time in the fileId / path as yyyyMMdd_HHmmss — both the legacy PHP
// (`date('Ymd_His')`) and the C# API (`DateTime.Now.ToString("yyyyMMdd_HHmmss")`) use it. Parse it
// so no extra API field or DB column is needed. Interpreted as UTC: the server stamps it in server
// time and EB (AL2023) runs UTC, so relative time is correct for any viewer's zone.
function postCreatedAt(fileId: string, path: string | null): Date | null {
  const re = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/
  const m = re.exec(fileId) ?? (path ? re.exec(path) : null)
  if (!m) return null
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]))
  return isNaN(dt.getTime()) ? null : dt
}

// Instagram-style relative age: 45s ago -> 3m ago -> 2h ago -> 4d ago -> 2w ago, then an absolute
// date for older posts. Computed from the current time at render, so a page reload re-ticks it.
function relativeTime(date: Date): string {
  const s = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d ago`
  const w = Math.floor(d / 7)
  if (w < 5) return `${w}w ago`
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function FeedCard({
  item,
  me,
  onToggleLike,
  onToggleSave,
  onDelete,
  onRemove,
}: {
  item: FeedItem
  me: Me | null
  onToggleLike: (item: FeedItem) => void
  onToggleSave: (item: FeedItem) => void
  onDelete: (item: FeedItem) => void
  onRemove: (fileId: string) => void
}) {
  const [showComments, setShowComments] = useState(false)
  const [showShare, setShowShare] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const isOwner = !!me?.username && me.username === item.uploadedBy
  const created = postCreatedAt(item.fileId, item.path)

  // Always share the canonical prod permalink (never a localhost URL during dev).
  const shareUrl = `${CANONICAL_ORIGIN}/p/${item.fileId}`
  const shareText = `Check out this AI video by ${item.uploadedBy ?? 'someone'} on GooberBox`

  async function handleShare() {
    // Mobile browsers: native share sheet (SMS/iMessage/WhatsApp/installed apps). Desktop: our drawer.
    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({ title: 'GooberBox', text: shareText, url: shareUrl })
      } catch {
        /* user cancelled or dismissed — nothing to do */
      }
    } else {
      setShowShare(true)
    }
  }

  // If the video file is gone (deleted post/account), show a message then drop it from the feed.
  useEffect(() => {
    if (!unavailable) return
    const t = setTimeout(() => onRemove(item.fileId), 5000)
    return () => clearTimeout(t)
  }, [unavailable, item.fileId, onRemove])

  if (unavailable) {
    return (
      <div className="scroll-item unavailable">
        <div className="unavailable-msg">This video is not available</div>
        <div className="scroll-item-user">by <AuthorLink username={item.uploadedBy} me={me} /></div>
      </div>
    )
  }

  // Logged-in viewers only, never on your own posts, and only when the API sent the follow flag.
  const showFollow = !!me?.username && !!item.uploadedBy && !isOwner && item.authorFollowedByMe !== undefined

  return (
    <div className="scroll-item">
      <div className="scroll-item-user">
        by <AuthorLink username={item.uploadedBy} me={me} />
        {showFollow && (
          <>
            <span className="follow-sep" aria-hidden="true">·</span>
            <FollowButton username={item.uploadedBy!} serverFollowing={!!item.authorFollowedByMe} />
          </>
        )}
      </div>
      {created && (
        <div className="scroll-item-date" title={created.toLocaleString()}>
          {relativeTime(created)}
        </div>
      )}
      <video controls preload="metadata">
        <source
          src={`/api/videos/stream?path=${encodeURIComponent(item.path)}`}
          type="video/mp4"
          onError={() => setUnavailable(true)}
        />
        Your browser does not support HTML5 video.
      </video>
      <div className="scroll-item-actions">
        <button
          className={`card-act${item.likedByMe ? ' liked' : ''}`}
          onClick={() => onToggleLike(item)}
          disabled={!me?.username}
          title={me?.username ? (item.likedByMe ? 'Unlike' : 'Like') : 'Log in to like'}
          aria-label="Like"
        >
          <span className="heart" aria-hidden="true">{item.likedByMe ? '♥' : '♡'}</span>
          <span className="card-act-count">{item.likes}</span>
        </button>
        <button
          className={`card-act${item.savedByMe ? ' saved' : ''}`}
          onClick={() => onToggleSave(item)}
          disabled={!me?.username}
          title={me?.username ? (item.savedByMe ? 'Saved — tap to remove' : 'Save') : 'Log in to save'}
          aria-label="Save"
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
            fill={item.savedByMe ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2">
            <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
          </svg>
        </button>
        <button className="card-act" onClick={handleShare} title="Share this post" aria-label="Share this post">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
            fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 16V4" />
            <path d="M8 8l4-4 4 4" />
            <path d="M5 12v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
          </svg>
        </button>
        <button
          className={`card-act${showComments ? ' active' : ''}`}
          onClick={() => setShowComments((s) => !s)}
          title={showComments ? 'Hide comments' : 'Comments'}
          aria-label="Comments"
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
            fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 9 9 0 0 1-4-.9L3 21l1.9-5.5a8.38 8.38 0 0 1-.9-4 8.5 8.5 0 0 1 17 0z" />
          </svg>
        </button>
        {isOwner && (
          <button className="card-act danger" onClick={() => onDelete(item)} title="Delete post" aria-label="Delete post">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
              fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
          </button>
        )}
      </div>
      {showComments && <CommentsPanel fileId={item.fileId} me={me} />}
      {showShare && <ShareDrawer url={shareUrl} text={shareText} onClose={() => setShowShare(false)} />}
    </div>
  )
}

// Desktop fallback when the native share sheet (navigator.share) isn't available. Copy link + public
// share-intent links (no API keys); each opens in a new tab or the relevant app.
function ShareDrawer({ url, text, onClose }: { url: string; text: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard blocked — select the text so the user can copy manually.
      const input = document.getElementById('share-url-input') as HTMLInputElement | null
      input?.select()
    }
  }

  const u = encodeURIComponent(url)
  const t = encodeURIComponent(text)
  const tu = encodeURIComponent(`${text} ${url}`)
  const targets: { label: string; href: string }[] = [
    { label: 'SMS', href: `sms:?&body=${tu}` },
    { label: 'Email', href: `mailto:?subject=${encodeURIComponent('A GooberBox video')}&body=${tu}` },
    { label: 'WhatsApp', href: `https://wa.me/?text=${tu}` },
    { label: 'X', href: `https://twitter.com/intent/tweet?url=${u}&text=${t}` },
    { label: 'Facebook', href: `https://www.facebook.com/sharer/sharer.php?u=${u}` },
    { label: 'Telegram', href: `https://t.me/share/url?url=${u}&text=${t}` },
    { label: 'Reddit', href: `https://www.reddit.com/submit?url=${u}&title=${t}` },
  ]

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Share this post" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>Share this post</h3>
        <div className="share-copy">
          <input id="share-url-input" type="text" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" onClick={copy}>{copied ? 'Copied!' : 'Copy link'}</button>
        </div>
        <div className="share-grid">
          {targets.map((s) => (
            <a key={s.label} className="share-option" href={s.href} target="_blank" rel="noopener noreferrer" onClick={onClose}>
              {s.label}
            </a>
          ))}
        </div>
        <div className="modal-actions">
          <button type="button" className="delete-btn-video" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}

function CommentsPanel({ fileId, me }: { fileId: string; me: Me | null }) {
  const [comments, setComments] = useState<CommentItem[]>([])
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [posting, setPosting] = useState(false)
  const [error, setError] = useState('')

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
    setError('')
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
      } else {
        setError((await r.json().catch(() => ({})))?.error ?? 'Could not post your comment.')
      }
    } catch {
      setError('Network error. Please try again.')
    } finally {
      setPosting(false)
    }
  }

  async function deleteComment(id: number) {
    if (!confirm('Delete this comment?')) return
    const r = await fetch(`/api/comments/${id}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) setComments((prev) => prev.filter((c) => c.id !== id))
    else alert('Failed to delete comment.')
  }

  return (
    <div className="comments-panel">
      <div className="comment-list">
        {loading && <p className="comment-muted">Loading comments…</p>}
        {!loading && comments.length === 0 && <p className="comment-muted">No comments yet.</p>}
        {comments.map((c) => (
          <CommentRow key={c.id} comment={c} me={me} onDelete={deleteComment} />
        ))}
      </div>
      {me?.username ? (
        <>
          <form onSubmit={submit} className="comment-form">
            <input
              placeholder="Add a comment…"
              value={text}
              onChange={(e) => { setText(e.target.value); if (error) setError('') }}
              disabled={posting}
            />
            <button type="submit" disabled={posting || !text.trim()}>
              Post
            </button>
          </form>
          {error && <p className="moderation-warning">{error}</p>}
        </>
      ) : (
        <p className="comment-muted">Log in to comment.</p>
      )}
    </div>
  )
}

function CommentRow({
  comment,
  me,
  onDelete,
}: {
  comment: CommentItem
  me: Me | null
  onDelete: (id: number) => void
}) {
  const [showReplies, setShowReplies] = useState(false)
  const canDelete = !!me?.username && me.username === comment.username
  return (
    <div className="comment">
      <div className="comment-head">
        <span className="comment-user">{comment.username ?? 'anon'}</span>
        <span className="comment-body">{comment.content}</span>
      </div>
      <div className="comment-actions">
        <a href="#" onClick={(e) => { e.preventDefault(); setShowReplies((s) => !s) }}>
          {showReplies ? 'Hide replies' : 'Replies'}
        </a>
        {canDelete && (
          <a href="#" className="comment-del" onClick={(e) => { e.preventDefault(); onDelete(comment.id) }}>
            Delete
          </a>
        )}
      </div>
      {showReplies && <RepliesPanel commentId={comment.id} me={me} commentOwner={comment.username} />}
    </div>
  )
}

function RepliesPanel({
  commentId,
  me,
  commentOwner,
}: {
  commentId: number
  me: Me | null
  commentOwner: string | null
}) {
  const [replies, setReplies] = useState<ReplyItem[]>([])
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    fetch(`/api/comments/${commentId}/replies`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: ReplyItem[]) => setReplies(Array.isArray(d) ? d : []))
      .catch(() => setReplies([]))
      .finally(() => setLoading(false))
  }, [commentId])

  async function deleteReply(id: number) {
    if (!confirm('Delete this reply?')) return
    const r = await fetch(`/api/comments/${commentId}/replies/${id}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) setReplies((prev) => prev.filter((x) => x.id !== id))
    else alert('Failed to delete reply.')
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const content = text.trim()
    if (!content) return
    setError('')
    try {
      const r = await fetch(`/api/comments/${commentId}/replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ content }),
      })
      if (r.ok) {
        const data = await r.json()
        setReplies((prev) => [...prev, data.reply])
        setText('')
      } else {
        setError((await r.json().catch(() => ({})))?.error ?? 'Could not post your reply.')
      }
    } catch {
      setError('Network error. Please try again.')
    }
  }

  return (
    <div className="replies-panel">
      {loading && <p className="comment-muted">Loading…</p>}
      {replies.map((r) => {
        const canDelete = !!me?.username && (me.username === r.username || me.username === commentOwner)
        return (
          <div className="reply" key={r.id}>
            <span className="comment-user">{r.username ?? r.name ?? 'anon'}</span>
            <span className="comment-body">{r.content}</span>
            {canDelete && (
              <a
                href="#"
                className="comment-del reply-del"
                onClick={(e) => {
                  e.preventDefault()
                  deleteReply(r.id)
                }}
              >
                Delete
              </a>
            )}
          </div>
        )
      })}
      {me?.username && (
        <>
          <form onSubmit={submit} className="comment-form">
            <input placeholder="Reply…" value={text} onChange={(e) => { setText(e.target.value); if (error) setError('') }} />
            <button type="submit" disabled={!text.trim()}>Reply</button>
          </form>
          {error && <p className="moderation-warning">{error}</p>}
        </>
      )}
    </div>
  )
}

function Messages({
  me,
  convos,
  reloadConvos,
  unread,
  onRead,
}: {
  me: Me | null
  convos: Convo[]
  reloadConvos: () => void
  unread: Set<number>
  onRead: (conversationId: number, lastMessageId: number) => void
}) {
  const [selected, setSelected] = useState<Convo | null>(null)
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [newUser, setNewUser] = useState('')
  const [searchResults, setSearchResults] = useState<string[] | null>(null) // null = not searched yet
  const lastIdRef = useRef(0)
  const [searchParams, setSearchParams] = useSearchParams()

  const isDraft = selected != null && selected.conversationId === 0

  function openConvo(c: Convo) {
    setSelected(c)
    if (c.conversationId > 0 && c.lastMessageId) onRead(c.conversationId, c.lastMessageId)
  }

  // Deep link from a profile's "Message" button: /messages?to=<username> opens that chat (an existing
  // conversation if there is one, otherwise a draft), then strips the param so it won't re-fire.
  useEffect(() => {
    const to = searchParams.get('to')
    if (!to) return
    const existing = convos.find((c) => c.participant === to)
    setSelected(existing ?? { conversationId: 0, participant: to, lastMessageTime: '' })
    setSearchParams({}, { replace: true })
  }, [searchParams, convos, setSearchParams])

  // Full history on selecting a real conversation (drafts have no server conversation yet).
  useEffect(() => {
    lastIdRef.current = 0
    if (!selected || selected.conversationId === 0) {
      setMsgs([])
      return
    }
    const convoId = selected.conversationId
    let active = true
    fetch(`/api/messages?conversationId=${convoId}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: Msg[]) => {
        if (!active) return
        const arr = Array.isArray(d) ? d : []
        setMsgs(arr)
        lastIdRef.current = arr.length ? arr[arr.length - 1].messageId : 0
        if (arr.length) onRead(convoId, lastIdRef.current)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [selected, onRead])

  // Poll for newer messages while a conversation is open.
  useEffect(() => {
    if (!selected || selected.conversationId === 0) return
    const convoId = selected.conversationId
    const id = setInterval(() => {
      fetch(`/api/messages?conversationId=${convoId}&afterId=${lastIdRef.current}`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : []))
        .then((d: Msg[]) => {
          const arr = Array.isArray(d) ? d : []
          if (arr.length) {
            setMsgs((prev) => [...prev, ...arr])
            lastIdRef.current = arr[arr.length - 1].messageId
            onRead(convoId, lastIdRef.current) // reading an open thread marks it read
          }
        })
        .catch(() => {})
    }, 3000)
    return () => clearInterval(id)
  }, [selected, onRead])

  async function send(e: React.FormEvent) {
    e.preventDefault()
    if (!selected || !text.trim()) return
    // conversationId 0 (a draft) tells the server to find-or-create the conversation together with
    // this first message, so no empty conversation row is ever created.
    const r = await fetch('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        conversationId: selected.conversationId,
        receiverUser: selected.participant,
        content: text.trim(),
      }),
    })
    if (r.status === 404) {
      alert('User not found')
      return
    }
    if (!r.ok) return
    const m = await r.json() // { messageId, content, sender, unixSeconds, conversationId }
    if (selected.conversationId === 0) setSelected({ ...selected, conversationId: m.conversationId })
    setMsgs((prev) => [...prev, { messageId: m.messageId, content: m.content, sender: m.sender, unixSeconds: m.unixSeconds }])
    lastIdRef.current = m.messageId
    setText('')
    reloadConvos()
    onRead(m.conversationId, m.messageId)
  }

  async function search(e: React.FormEvent) {
    e.preventDefault()
    const q = newUser.trim()
    if (q.length < 2) return
    try {
      const r = await fetch(`/api/users/search?term=${encodeURIComponent(q)}`, { credentials: 'same-origin' })
      const d = r.ok ? await r.json() : []
      setSearchResults(Array.isArray(d) ? d : [])
    } catch {
      setSearchResults([])
    }
  }

  // Open a chat with a searched user (a draft; the conversation is created on the first message).
  function openDraft(username: string) {
    setNewUser('')
    setSearchResults(null)
    setSelected({ conversationId: 0, participant: username, lastMessageTime: '' })
  }

  if (!me?.username) {
    return (
      <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto', padding: 16 }}>
        <p>Log in to view your messages.</p>
      </div>
    )
  }

  return (
    <div className="messenger">
      <aside className="convo-list">
        <form onSubmit={search} className="new-convo">
          <input
            placeholder="Search users…"
            value={newUser}
            onChange={(e) => {
              setNewUser(e.target.value)
              setSearchResults(null)
            }}
          />
          <button type="submit">Search</button>
        </form>
        {searchResults !== null &&
          (searchResults.length === 0 ? (
            <p className="comment-muted" style={{ padding: 8 }}>No user found.</p>
          ) : (
            searchResults.map((u) => (
              <div key={u} className="convo-row search-hit" onClick={() => openDraft(u)}>
                <span className="convo-name">{u}</span>
                <span className="search-hit-label">Start chat</span>
              </div>
            ))
          ))}
        {isDraft && (
          <div className="convo-row active">
            <span className="convo-name">{selected!.participant}</span>
          </div>
        )}
        {convos.length === 0 && !isDraft && searchResults === null && (
          <p className="comment-muted" style={{ padding: 8 }}>No conversations yet.</p>
        )}
        {convos.map((c) => (
          <div
            key={c.conversationId}
            className={`convo-row${selected?.conversationId === c.conversationId ? ' active' : ''}`}
            onClick={() => openConvo(c)}
          >
            <span className={`convo-name${unread.has(c.conversationId) ? ' unread' : ''}`}>{c.participant}</span>
          </div>
        ))}
      </aside>
      <section className="thread">
        {!selected ? (
          <p className="comment-muted" style={{ padding: 16 }}>Select a conversation.</p>
        ) : (
          <>
            <div className="thread-head">{selected.participant}</div>
            <div className="thread-msgs">
              {msgs.map((m) => (
                <div key={m.messageId} className={`msg${m.sender === me.username ? ' mine' : ''}`}>
                  <span className="msg-content">{m.content}</span>
                  {m.unixSeconds > 0 && (
                    <span className="msg-time">
                      {new Date(m.unixSeconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  )}
                </div>
              ))}
              {isDraft && <p className="comment-muted" style={{ padding: 8 }}>New conversation. Send a message to start.</p>}
            </div>
            <form onSubmit={send} className="thread-send">
              <input placeholder="Type a message…" value={text} onChange={(e) => setText(e.target.value)} />
              <button type="submit" disabled={!text.trim()}>
                Send
              </button>
            </form>
          </>
        )}
      </section>
    </div>
  )
}

function Generate({
  me,
  status,
  message,
  onGenerate,
  onStop,
  onDone,
}: {
  me: Me | null
  status: GenStatus
  message: string
  onGenerate: (body: Record<string, unknown>) => void
  onStop: () => void
  onDone: () => void
}) {
  const [prompt, setPrompt] = useState('')
  const [numScenes, setNumScenes] = useState(0)
  const [voice, setVoice] = useState(false)
  const [music, setMusic] = useState(false)
  const [narrationPrompt, setNarrationPrompt] = useState('')
  const [musicPrompt, setMusicPrompt] = useState('')
  const [voices, setVoices] = useState<{ id: string; name: string; description: string }[]>([])
  const [voiceId, setVoiceId] = useState('')
  // When the server's auto-narration/music flag is on, the model authors the narration and music, so we
  // hide the direction inputs and don't send them (GET /generate/config).
  const [autoNM, setAutoNM] = useState(false)

  const busy = status === 'working' || status === 'stopping'

  useEffect(() => {
    fetch('/api/generate/config', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setAutoNM(!!d?.autoNarrationMusic))
      .catch(() => {})
  }, [])

  // Load narrator voices the first time narration is enabled.
  useEffect(() => {
    if (!voice || voices.length) return
    fetch('/api/generate/voices', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d) => setVoices(Array.isArray(d) ? d : []))
      .catch(() => {})
  }, [voice, voices.length])

  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!prompt.trim()) return
    onGenerate({
      prompt: prompt.trim(),
      // Hands-off auto mode: send only the prompt (the model decides scenes, narration, music, voices);
      // the toggles/pickers/direction fields don't apply and aren't sent.
      numScenes: autoNM ? 0 : numScenes,
      voice: autoNM ? undefined : voice,
      music: autoNM ? undefined : music,
      voiceId: autoNM ? undefined : voiceId || undefined,
      narrationPrompt: autoNM ? undefined : narrationPrompt.trim() || undefined,
      musicPrompt: autoNM ? undefined : musicPrompt.trim() || undefined,
    })
  }

  if (!me?.username) {
    return (
      <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto', padding: 16 }}>
        <p>Log in to create videos.</p>
      </div>
    )
  }

  return (
    <div className="conversations-community" style={{ maxWidth: 560, margin: '2rem auto', padding: 16 }}>
      <h2>Generate a video</h2>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <textarea
          placeholder="Enter a prompt for your video…"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={4}
          disabled={busy}
          style={{ fontSize: 15 }}
        />
        {!autoNM && (
          <label>
            Scenes (0 = auto):{' '}
            <input
              type="number"
              min={0}
              max={8}
              value={numScenes}
              onChange={(e) => setNumScenes(Number(e.target.value))}
              style={{ width: 60 }}
              disabled={busy}
            />
          </label>
        )}
        {!autoNM && (
          <>
            <label>
              <input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} disabled={busy} /> Narration
            </label>
            {voice && (
              <>
                <select value={voiceId} onChange={(e) => setVoiceId(e.target.value)} disabled={busy}>
                  <option value="">
                    {voices.length ? 'Default narrator (first available)' : 'Default narrator'}
                  </option>
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}: {v.description}
                    </option>
                  ))}
                </select>
                <input
                  placeholder="Narration guidance (optional): tone, who speaks, what to emphasize…"
                  value={narrationPrompt}
                  onChange={(e) => setNarrationPrompt(e.target.value)}
                  disabled={busy}
                />
              </>
            )}
            <label>
              <input type="checkbox" checked={music} onChange={(e) => setMusic(e.target.checked)} disabled={busy} /> Music
            </label>
            {music && (
              <input
                placeholder="Describe the music (optional): e.g. dreamy ambient synth, upbeat lo-fi…"
                value={musicPrompt}
                onChange={(e) => setMusicPrompt(e.target.value)}
                disabled={busy}
              />
            )}
          </>
        )}
        {autoNM && (
          <p className="comment-muted" style={{ margin: 0, fontSize: 13 }}>
            Just describe your video. GooberBox writes the narration and music (and picks the voices) from your prompt.
            Say things like “no music” or “no narration” if you want to leave one out.
          </p>
        )}
        {status === 'working' ? (
          <button type="button" className="delete-btn-video" onClick={onStop}>
            Stop generating
          </button>
        ) : status === 'stopping' ? (
          <button type="button" className="delete-btn-video" disabled>
            Stopping…
          </button>
        ) : (
          <button type="submit" disabled={!prompt.trim()}>
            Generate
          </button>
        )}
      </form>
      {status === 'working' && (
        <p className="comment-muted">
          Generating{voice ? ' + narration' : ''}{music ? ' + music' : ''}… this can take a few minutes. You can leave
          this page. It keeps running, and the status stays here.
        </p>
      )}
      {status === 'stopping' && <p className="comment-muted">Stopping the generation…</p>}
      {status === 'done' && (
        <p style={{ color: '#4ade80' }}>
          {message} <button onClick={onDone}>View in community</button>
        </p>
      )}
      {status === 'error' && <p style={{ color: 'var(--accent-2)' }}>{message}</p>}
    </div>
  )
}

// Profile: the signed-in user's own posts only, with total post + like counts, and (moved off the nav)
// the Delete Account action. Posts reuse <FeedCard>, so likes/comments/replies/delete all behave as on the feed.
function Profile({ me, onDeleteAccount, setMe }: { me: Me | null; onDeleteAccount: () => void; setMe: (m: Me | null) => void }) {
  const [posts, setPosts] = useState<FeedItem[]>([])
  const [postCount, setPostCount] = useState(0)
  const [totalLikes, setTotalLikes] = useState(0)
  const [followers, setFollowers] = useState(0)
  const [following, setFollowing] = useState(0)
  const [loading, setLoading] = useState(true)
  const [showFeedback, setShowFeedback] = useState(false)

  useEffect(() => {
    if (!me?.username) return
    fetch('/api/items/mine', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : { posts: [], postCount: 0, totalLikes: 0, followers: 0, following: 0 }))
      .then((d) => {
        setPosts(Array.isArray(d.posts) ? d.posts : [])
        setPostCount(d.postCount ?? 0)
        setTotalLikes(d.totalLikes ?? 0)
        setFollowers(d.followers ?? 0)
        setFollowing(d.following ?? 0)
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [me])

  async function toggleLike(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/like`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setPosts((prev) =>
      prev.map((it) => (it.fileId === item.fileId ? { ...it, likedByMe: data.action === 'liked', likes: data.newLikeCount } : it)),
    )
    setTotalLikes((n) => Math.max(0, n + (data.action === 'liked' ? 1 : -1)))
  }

  async function toggleSave(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/save`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setPosts((prev) =>
      prev.map((it) => (it.fileId === item.fileId ? { ...it, savedByMe: data.action === 'saved' } : it)),
    )
  }

  function removePost(fileId: string) {
    setPosts((prev) => {
      const gone = prev.find((it) => it.fileId === fileId)
      if (gone) setTotalLikes((n) => Math.max(0, n - gone.likes))
      return prev.filter((it) => it.fileId !== fileId)
    })
    setPostCount((n) => Math.max(0, n - 1))
  }

  async function deletePost(item: FeedItem) {
    if (!confirm('Delete this post? This cannot be undone.')) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) removePost(item.fileId)
    else alert('Failed to delete post.')
  }

  if (!me?.username) {
    return (
      <div className="conversations-community">
        <p>Please log in to view your profile.</p>
      </div>
    )
  }

  return (
    <>
      <div className="profile-header">
        <h2 className="profile-name">
          {me.username}
          <button
            type="button"
            className="send-btn"
            title="Contact GooberBox"
            aria-label="Contact GooberBox with a request or feedback"
            onClick={() => setShowFeedback(true)}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
              <path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z" />
            </svg>
          </button>
        </h2>
        <div className="profile-stats">
          <div className="stat">
            <span className="stat-num">{postCount}</span>
            <span className="stat-label">{postCount === 1 ? 'Post' : 'Posts'}</span>
          </div>
          <div className="stat">
            <span className="stat-num">{totalLikes}</span>
            <span className="stat-label">{totalLikes === 1 ? 'Like' : 'Likes'}</span>
          </div>
        </div>
        <FollowCounts username={me.username} followers={followers} following={following} />
        <Link to="/saved" className="profile-saved-link">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"
            fill="currentColor" stroke="currentColor" strokeWidth="2">
            <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
          </svg>
          Saved posts
        </Link>
        <ProfileEmail me={me} onChange={(email) => setMe({ ...me, email })} />
        <button className="profile-delete" onClick={onDeleteAccount}>
          Delete account
        </button>
      </div>

      <div className="scroll-container">
        {loading && <p>Loading…</p>}
        {!loading && posts.length === 0 && <p>You haven&apos;t posted anything yet.</p>}
        {posts.map((item) => (
          <FeedCard key={item.fileId} item={item} me={me} onToggleLike={toggleLike} onToggleSave={toggleSave} onDelete={deletePost} onRemove={removePost} />
        ))}
      </div>

      {showFeedback && <FeedbackDialog onClose={() => setShowFeedback(false)} />}
    </>
  )
}

// Saved posts — the current user's bookmarks. Reachable only from the profile (no nav tab). Reuses
// <FeedCard>, so like/comment/delete behave as elsewhere; un-bookmarking here drops the card from the list.
function Saved({ me }: { me: Me | null }) {
  const [posts, setPosts] = useState<FeedItem[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!me?.username) return
    fetch('/api/items/saved', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: FeedItem[]) => setPosts(Array.isArray(d) ? d : []))
      .catch(() => setPosts([]))
      .finally(() => setLoading(false))
  }, [me])

  async function toggleLike(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/like`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setPosts((prev) =>
      prev.map((it) => (it.fileId === item.fileId ? { ...it, likedByMe: data.action === 'liked', likes: data.newLikeCount } : it)),
    )
  }

  // Un-bookmarking on this page removes the post — it no longer belongs in the saved list.
  async function toggleSave(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/save`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    if (data.action === 'unsaved') setPosts((prev) => prev.filter((it) => it.fileId !== item.fileId))
  }

  function removePost(fileId: string) {
    setPosts((prev) => prev.filter((it) => it.fileId !== fileId))
  }

  async function deletePost(item: FeedItem) {
    if (!confirm('Delete this post? This cannot be undone.')) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) removePost(item.fileId)
    else alert('Failed to delete post.')
  }

  if (!me?.username) {
    return (
      <div className="conversations-community">
        <p>Please log in to view your saved posts.</p>
      </div>
    )
  }

  return (
    <>
      <div className="profile-header">
        <h2 className="profile-name">Saved posts</h2>
        <Link to="/profile" className="profile-saved-link">
          Back to profile
        </Link>
      </div>
      <div className="scroll-container">
        {loading && <p>Loading…</p>}
        {!loading && posts.length === 0 && <p>You haven&apos;t saved any posts yet.</p>}
        {posts.map((item) => (
          <FeedCard key={item.fileId} item={item} me={me} onToggleLike={toggleLike} onToggleSave={toggleSave} onDelete={deletePost} onRemove={removePost} />
        ))}
      </div>
    </>
  )
}

// Single post at /p/:fileId — the shareable permalink. Public (anonymous allowed); reuses <FeedCard>
// so like/save/comments/delete behave as on the feed.
function Post({ me }: { me: Me | null }) {
  const { fileId } = useParams<{ fileId: string }>()
  const navigate = useNavigate()
  const [item, setItem] = useState<FeedItem | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>('loading')

  useEffect(() => {
    if (!fileId) {
      setStatus('missing')
      return
    }
    setStatus('loading')
    fetch(`/api/items/${encodeURIComponent(fileId)}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: FeedItem | null) => {
        if (d && d.fileId) {
          setItem(d)
          setStatus('ready')
        } else setStatus('missing')
      })
      .catch(() => setStatus('missing'))
  }, [fileId])

  async function toggleLike(it: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(it.fileId)}/like`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setItem((prev) => (prev ? { ...prev, likedByMe: data.action === 'liked', likes: data.newLikeCount } : prev))
  }

  async function toggleSave(it: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(it.fileId)}/save`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const data = await r.json()
    setItem((prev) => (prev ? { ...prev, savedByMe: data.action === 'saved' } : prev))
  }

  async function deletePost(it: FeedItem) {
    if (!confirm('Delete this post? This cannot be undone.')) return
    const r = await fetch(`/api/items/${encodeURIComponent(it.fileId)}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) navigate('/')
    else alert('Failed to delete post.')
  }

  const author = item?.uploadedBy ?? null

  return (
    <>
      <Seo
        title={author ? `Video by ${author} · GooberBox` : 'Post · GooberBox'}
        description={author ? `Watch this AI video by ${author} on GooberBox.` : 'Watch this AI video on GooberBox.'}
      />
      <div className="scroll-container">
        <p style={{ margin: '0 0 4px' }}>
          <Link to="/">Back to the community</Link>
        </p>
        {status === 'loading' && <p>Loading…</p>}
        {status === 'missing' && <p>This post is no longer available.</p>}
        {status === 'ready' && item && (
          <FeedCard
            item={item}
            me={me}
            onToggleLike={toggleLike}
            onToggleSave={toggleSave}
            onDelete={deletePost}
            onRemove={() => setStatus('missing')}
          />
        )}
      </div>
    </>
  )
}

// Another user's public profile (/u/:username): follower/following counts (click to see the lists in an
// overlay), follow/unfollow, message, restrict, block — and their posts. Mutual block hides content and
// shows a blocked state. Reachable by clicking an author name anywhere a post is shown.
function UserProfile({ me, showToast }: { me: Me | null; showToast: (m: string) => void }) {
  const { username = '' } = useParams<{ username: string }>()
  const navigate = useNavigate()
  const { follows, setFollow, forgetFollow } = useOutletContext<AppContext>()
  const [data, setData] = useState<ProfileView | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>('loading')
  const [posts, setPosts] = useState<FeedItem[]>([])
  const [busy, setBusy] = useState(false)

  const isMe = !!me?.username && me.username === username

  useEffect(() => {
    setStatus('loading')
    fetch(`/api/users/${encodeURIComponent(username)}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: ProfileView | null) => {
        if (d && d.username) {
          setData(d)
          setPosts(Array.isArray(d.posts) ? d.posts : [])
          setStatus('ready')
          forgetFollow(d.username) // fresh server state wins over an earlier click
        } else setStatus('missing')
      })
      .catch(() => setStatus('missing'))
  }, [username, forgetFollow])

  async function toggleLike(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/like`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const d = await r.json()
    setPosts((prev) => prev.map((it) => (it.fileId === item.fileId ? { ...it, likedByMe: d.action === 'liked', likes: d.newLikeCount } : it)))
  }

  async function toggleSave(item: FeedItem) {
    if (!me?.username) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}/save`, { method: 'POST', credentials: 'same-origin' })
    if (!r.ok) return
    const d = await r.json()
    setPosts((prev) => prev.map((it) => (it.fileId === item.fileId ? { ...it, savedByMe: d.action === 'saved' } : it)))
  }

  async function deletePost(item: FeedItem) {
    if (!confirm('Delete this post? This cannot be undone.')) return
    const r = await fetch(`/api/items/${encodeURIComponent(item.fileId)}`, { method: 'DELETE', credentials: 'same-origin' })
    if (r.ok) setPosts((prev) => prev.filter((it) => it.fileId !== item.fileId))
    else alert('Failed to delete post.')
  }


  // kind is the server value: 'none' | 'restrict' | 'block'.
  async function setRel(kind: 'none' | 'restrict' | 'block') {
    if (!data || busy) return
    setBusy(true)
    try {
      const wasBlocked = data.viewer.relationship === 'block'
      const r = await fetch(`/api/users/${encodeURIComponent(username)}/relationship`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ kind }),
      })
      if (!r.ok) return
      // Blocking/unblocking flips whether posts and follow state are visible, so re-fetch the profile for
      // an accurate view; restrict/unrestrict only changes a flag, so patch it in place.
      if (kind === 'block' || wasBlocked) {
        const pr = await fetch(`/api/users/${encodeURIComponent(username)}`, { credentials: 'same-origin' })
        if (pr.ok) {
          const pd: ProfileView = await pr.json()
          setData(pd)
          setPosts(Array.isArray(pd.posts) ? pd.posts : [])
          forgetFollow(pd.username) // a block removed any follow server-side
        }
      } else {
        const disp: Relationship = kind === 'restrict' ? 'restrict' : 'none'
        setData({ ...data, viewer: { ...data.viewer, relationship: disp } })
      }
      showToast(kind === 'block' ? 'Blocked.' : kind === 'restrict' ? 'Restricted.' : wasBlocked ? 'Unblocked.' : 'Removed.')
    } finally {
      setBusy(false)
    }
  }

  if (status === 'loading') {
    return (
      <div className="scroll-container">
        <p>Loading…</p>
      </div>
    )
  }
  if (status === 'missing' || !data) {
    return (
      <div className="conversations-community" style={{ maxWidth: 420, margin: '2rem auto', padding: 16, textAlign: 'center' }}>
        <Seo title="User not found · GooberBox" description="That user doesn’t exist." index={false} />
        <h2>User not found</h2>
        <p>
          <Link to="/">Back to the community</Link>
        </p>
      </div>
    )
  }

  const { relationship, blockedMe } = data.viewer
  // Follow state + count: a click made this session (here or on a post card) wins over the fetched profile.
  const followEntry = follows[data.username]
  const followedByMe = followEntry?.following ?? data.viewer.followedByMe
  const followers = followEntry?.followers ?? data.followers
  const iBlocked = relationship === 'block'
  const restricted = relationship === 'restrict'

  return (
    <>
      <Seo title={`${data.username} · GooberBox`} description={`${data.username}'s AI videos on GooberBox.`} index={false} />
      <div className="profile-header user-profile-header">
        <h2 className="profile-name">{data.username}</h2>
        <div className="profile-stats">
          <div className="stat">
            <span className="stat-num">{data.postCount}</span>
            <span className="stat-label">{data.postCount === 1 ? 'Post' : 'Posts'}</span>
          </div>
          <div className="stat">
            <span className="stat-num">{data.totalLikes}</span>
            <span className="stat-label">{data.totalLikes === 1 ? 'Like' : 'Likes'}</span>
          </div>
        </div>
        <FollowCounts username={data.username} followers={followers} following={data.following} />

        {isMe ? (
          <Link to="/profile" className="profile-saved-link">Go to your profile</Link>
        ) : blockedMe ? (
          <p className="comment-muted">This account is unavailable.</p>
        ) : iBlocked ? (
          <div className="user-actions">
            <button type="button" className="ua-btn" disabled={busy} onClick={() => setRel('none')}>Unblock</button>
          </div>
        ) : me?.username ? (
          <div className="user-actions">
            <button
              type="button"
              className={`ua-btn${followedByMe ? ' active' : ''}`}
              disabled={busy || !!followEntry?.pending}
              onClick={() => setFollow(data.username, !followedByMe)}
            >
              {followedByMe ? 'Following' : 'Follow'}
            </button>
            <button type="button" className="ua-btn" onClick={() => navigate(`/messages?to=${encodeURIComponent(data.username)}`)}>
              Message
            </button>
            <button type="button" className="ua-btn" disabled={busy} onClick={() => setRel(restricted ? 'none' : 'restrict')}>
              {restricted ? 'Unrestrict' : 'Restrict'}
            </button>
            <button type="button" className="ua-btn danger" disabled={busy} onClick={() => setRel('block')}>Block</button>
          </div>
        ) : (
          <div className="user-actions">
            <Link to={`/login?next=${encodeURIComponent('/u/' + data.username)}`} className="ua-btn">Log in to follow</Link>
          </div>
        )}

        {restricted && (
          <p className="comment-muted restrict-note">
            You've restricted {data.username} — their posts are hidden from your feed. You still see their comments, and they can still message you.
          </p>
        )}
      </div>

      {!blockedMe && !iBlocked && (
        <div className="scroll-container">
          {posts.length === 0 && <p>No posts yet.</p>}
          {posts.map((item) => (
            <FeedCard
              key={item.fileId}
              item={item}
              me={me}
              onToggleLike={toggleLike}
              onToggleSave={toggleSave}
              onDelete={deletePost}
              onRemove={(id) => setPosts((prev) => prev.filter((it) => it.fileId !== id))}
            />
          ))}
        </div>
      )}
    </>
  )
}

// Email on the profile — add / change / clear (blank clears). Needed for password reset. PATCH /auth/email.
function ProfileEmail({ me, onChange }: { me: Me; onChange: (email: string | null) => void }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(me.email ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    setBusy(true)
    setError('')
    try {
      const r = await fetch('/api/auth/email', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email: value.trim() || null }),
      })
      if (r.ok) {
        const d = await r.json()
        onChange(d.email ?? null)
        setEditing(false)
      } else {
        setError((await r.json().catch(() => ({})))?.error ?? 'Could not save your email.')
      }
    } catch {
      setError('Network error.')
    } finally {
      setBusy(false)
    }
  }

  if (!editing) {
    return (
      <div className="profile-email">
        <span className="profile-email-label">Email: {me.email ? me.email : <em>none</em>}</span>
        <button
          type="button"
          className="link-btn"
          onClick={() => { setValue(me.email ?? ''); setError(''); setEditing(true) }}
        >
          {me.email ? 'Change' : 'Add'}
        </button>
        {!me.email && <span className="profile-email-hint">(needed to reset your password)</span>}
      </div>
    )
  }

  return (
    <div className="profile-email editing">
      <input
        type="email"
        placeholder="you@example.com"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        disabled={busy}
      />
      <button type="button" onClick={save} disabled={busy}>Save</button>
      <button type="button" className="link-btn" onClick={() => { setEditing(false); setError('') }} disabled={busy}>
        Cancel
      </button>
      {error && <span style={{ color: 'var(--accent-2)' }}>{error}</span>}
    </div>
  )
}

// "Contact GooberBox" modal opened from the profile. Pick Request or Feedback, type a message, Send
// (POST /api/feedback → emailed to the GooberBox account) or Cancel. Closes on backdrop click / Esc.
function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const [type, setType] = useState<'request' | 'feedback'>('request')
  const [message, setMessage] = useState('')
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle')
  const [error, setError] = useState('')

  // Close on Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const busy = status === 'sending' || status === 'sent'

  async function send() {
    const body = message.trim()
    if (!body) return
    setStatus('sending')
    setError('')
    try {
      const r = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ type, message: body }),
      })
      if (r.ok) {
        setStatus('sent')
        setTimeout(onClose, 1200)
      } else {
        const d = await r.json().catch(() => ({}))
        setError(d?.error ?? 'Could not send. Please try again.')
        setStatus('error')
      }
    } catch {
      setError('Network error. Please try again.')
      setStatus('error')
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Contact GooberBox" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>Contact GooberBox</h3>
        <p className="comment-muted" style={{ margin: 0 }}>Send us a request or some feedback.</p>
        <div className="feedback-type">
          <label>
            <input type="radio" name="feedback-type" checked={type === 'request'} onChange={() => setType('request')} disabled={busy} /> Request
          </label>
          <label>
            <input type="radio" name="feedback-type" checked={type === 'feedback'} onChange={() => setType('feedback')} disabled={busy} /> Feedback
          </label>
        </div>
        <textarea
          placeholder={type === 'request' ? 'What would you like to see?' : 'Share your feedback…'}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={5}
          disabled={busy}
          autoFocus
        />
        {status === 'sent' && <p style={{ color: '#4ade80', margin: 0 }}>Sent, thanks!</p>}
        {status === 'error' && <p style={{ color: 'var(--accent-2)', margin: 0 }}>{error}</p>}
        <div className="modal-actions">
          <button type="button" className="delete-btn-video" onClick={onClose} disabled={status === 'sending'}>
            Cancel
          </button>
          <button type="button" onClick={send} disabled={!message.trim() || busy}>
            {status === 'sending' ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  )
}
