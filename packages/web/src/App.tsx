import { useState, useEffect, useMemo } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useParams } from 'react-router-dom'
import WorkflowPreview from './views/WorkflowPreview'
import ReviewSubmit from './views/ReviewSubmit'
import TaskSubmit from './views/TaskSubmit'
import WorkflowTemplateList from './views/WorkflowTemplateList'
import WorkflowTemplatePreview from './views/WorkflowTemplatePreview'
import ScheduledReminderList from './views/ScheduledReminderList'
import WorkflowInstanceList from './views/WorkflowInstanceList'
import WorkflowInstanceDetail from './views/WorkflowInstanceDetail'
import { anonymousViewer, type WorkflowViewer } from './services/instanceApi'

type Theme = 'dark' | 'light'

const STORAGE_KEY = 'wfe-theme'

function getInitialTheme(): Theme {
  const params = new URLSearchParams(window.location.search)
  const fromParam = params.get('theme')
  if (fromParam === 'light' || fromParam === 'dark') return fromParam
  const saved = localStorage.getItem(STORAGE_KEY)
  if (saved === 'light' || saved === 'dark') return saved
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function detectEmbedded(): boolean {
  try { return window.self !== window.top } catch { return true }
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme)
  const [adminToken, setAdminToken] = useState('')
  const [viewer, setViewer] = useState<WorkflowViewer>(anonymousViewer)
  const embedded = useMemo(detectEmbedded, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem(STORAGE_KEY, theme)
  }, [theme])

  useEffect(() => {
    function handleMessage(e: MessageEvent) {
      if (e.source !== window.parent) return
      if (document.referrer && e.origin !== new URL(document.referrer).origin) return
      if (e.data?.type === 'theme-change') {
        const t = e.data.theme
        if (t === 'light' || t === 'dark') setTheme(t)
      }
      if (e.data?.type === 'admin-auth') {
        setAdminToken(typeof e.data.token === 'string' ? e.data.token : '')
      }
      if (e.data?.type === 'workflow-auth') {
        const data = e.data
        setViewer({
          token: typeof data.token === 'string' ? data.token : '',
          kind: data.kind === 'admin' || data.kind === 'person' ? data.kind : null,
          id: typeof data.id === 'string' ? data.id : null,
          members: Array.isArray(data.members) ? data.members.filter((member: unknown): member is { id: string; name: string } =>
            member !== null && typeof member === 'object' && 'id' in member && typeof member.id === 'string' && 'name' in member && typeof member.name === 'string') : [],
        })
      }
    }
    window.addEventListener('message', handleMessage)
    if (window.parent !== window && document.referrer) window.parent.postMessage({ type: 'wfe-ready' }, new URL(document.referrer).origin)
    return () => window.removeEventListener('message', handleMessage)
  }, [])

  const toggleTheme = () => setTheme(t => t === 'dark' ? 'light' : 'dark')

  return (
    <div className="wfe-web">
    <BrowserRouter basename="/web">
      <Routes>
        <Route path="/" element={<WorkflowPreview theme={theme} onToggleTheme={toggleTheme} embedded={embedded} />} />
        <Route path="/templates" element={<WorkflowTemplateList theme={theme} onToggleTheme={toggleTheme} embedded={embedded} adminToken={adminToken} />} />
        <Route path="/templates/:templateId" element={<WorkflowTemplatePreview theme={theme} onToggleTheme={toggleTheme} embedded={embedded} />} />
        <Route path="/reminders" element={<ScheduledReminderList theme={theme} onToggleTheme={toggleTheme} embedded={embedded} />} />
        <Route path="/instances" element={<WorkflowInstanceList theme={theme} onToggleTheme={toggleTheme} embedded={embedded} viewer={viewer} />} />
        <Route path="/instances/:instanceId" element={<WorkflowInstanceDetail theme={theme} onToggleTheme={toggleTheme} embedded={embedded} viewer={viewer} />} />
        <Route path="/workflows/:workflowId" element={<WorkflowRoute theme={theme} onToggleTheme={toggleTheme} embedded={embedded} />} />
        <Route path="/tasks/:instanceId/:stepId" element={<TaskSubmit theme={theme} onToggleTheme={toggleTheme} embedded={embedded} />} />
        <Route path="/reviews/:instanceId/:stepId" element={<ReviewSubmit theme={theme} onToggleTheme={toggleTheme} embedded={embedded} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
    </div>
  )
}

function WorkflowRoute(props: { theme: Theme; onToggleTheme: () => void; embedded: boolean }) {
  const { workflowId } = useParams()
  return <WorkflowPreview {...props} routeWorkflowId={workflowId ?? null} />
}
