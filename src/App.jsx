import { useEffect, useMemo, useState } from 'react'
import {
  Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Bell, BriefcaseBusiness,
  Building2, CalendarClock, CheckCircle2, ChevronDown, CircleHelp, ClipboardCheck,
  DollarSign, FileCheck2, FolderKanban, LayoutDashboard, ListTodo, LogOut, Menu, Plus,
  Search, Settings2, ShieldCheck, Target, Users, X, Zap, ClipboardList, History,
  UserRound
} from 'lucide-react'
import { isSupabaseConfigured, supabase } from './lib/supabase'
import { beginZitadelLogin, beginZitadelLogout, getWorkspaceAccess, getWorkspaceApi, getZitadelSession, isZitadelConfigured } from './lib/zitadel'
import { canUsePreviewMode, getLoginErrorMessage, getWorkspaceAuthState } from './lib/workspace-auth-state'

const NAV = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'WORKSPACE' },
  { id: 'tasks', label: 'Tasks & workflow', icon: ListTodo, group: 'WORKSPACE' },
  { id: 'growth', label: 'Growth & sales', icon: Target, group: 'WORKSPACE' },
  { id: 'finance', label: 'Finance', icon: DollarSign, group: 'WORKSPACE' },
  { id: 'projects', label: 'Projects', icon: FolderKanban, group: 'DELIVERY' },
  { id: 'qa', label: 'Quality assurance', icon: ClipboardCheck, group: 'DELIVERY' },
  { id: 'decisions', label: 'Decisions', icon: FileCheck2, group: 'MANAGEMENT' },
  { id: 'governance', label: 'Approvals & audit', icon: ShieldCheck, group: 'MANAGEMENT' },
]
const PROFILE_NAV = { id: 'profile', label: 'My profile', icon: UserRound, group: 'ACCOUNT' }
const DEMO_TASKS = [
  { id: 'd1', title: 'Prepare school systems marketing plan', department: 'Growth & marketing', priority: 'high', status: 'in_progress', due_date: '2026-10-22', owner_name: 'Shelton' },
  { id: 'd2', title: 'Define software QA service packages', department: 'IT & quality', priority: 'high', status: 'todo', due_date: '2026-10-23', owner_name: 'Cipher' },
  { id: 'd3', title: 'Agree first-quarter operating budget', department: 'Management', priority: 'medium', status: 'todo', due_date: '2026-10-24', owner_name: 'Partner review' },
  { id: 'd4', title: 'Create school prospect list', department: 'Growth & marketing', priority: 'medium', status: 'done', due_date: '2026-10-19', owner_name: 'Shelton' },
]
const DEMO_LEADS = [
  { id: 'l1', organization: 'School systems prospects', contact_name: 'Initial prospect research', stage: 'contacted', segment: 'Education', next_follow_up: '2026-10-22', owner_name: 'Shelton' },
  { id: 'l2', organization: 'Software QA opportunities', contact_name: 'Service validation', stage: 'new', segment: 'Software testing', next_follow_up: '2026-10-24', owner_name: 'Cipher' },
  { id: 'l3', organization: 'Potential delivery partner', contact_name: 'Partnership research', stage: 'meeting_booked', segment: 'Partnership', next_follow_up: '2026-10-26', owner_name: 'Unassigned' },
]
const DEMO_PROJECTS = [
  { id: 'p1', title: 'School systems go-to-market', status: 'in_progress', progress: 35, owner_name: 'Shelton', due_date: '2026-11-06' },
  { id: 'p2', title: 'QA service framework', status: 'planning', progress: 20, owner_name: 'Cipher', due_date: '2026-11-12' },
]
const titleCase = value => String(value || '').replaceAll('_', ' ').replace(/\b\w/g, s => s.toUpperCase())
const shortDate = value => value ? new Date(value + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'No date'
const initials = value => String(value || 'Partner').split(/\s+/).map(part => part[0]).join('').slice(0, 2).toUpperCase()

function Button({ children, variant = 'primary', ...props }) {
  return <button className={'button ' + variant} {...props}>{children}</button>
}
function readPreviewRecords(key, fallback) {
  try { return JSON.parse(window.localStorage.getItem(key)) || fallback } catch { return fallback }
}
function Stat({ label, value, note, icon: Icon, trend }) {
  return <div className="stat-card"><div className="stat-top"><span>{label}</span><span className="stat-icon"><Icon size={17}/></span></div><strong className="stat-value">{value}</strong><div className="stat-note">{trend === 'up' ? <ArrowUpRight size={14}/> : trend === 'down' ? <ArrowDownRight size={14}/> : <Activity size={14}/>}<span>{note}</span></div></div>
}
function Badge({ children, tone = 'neutral' }) { return <span className={'badge ' + tone}>{children}</span> }
function Empty({ title, text }) { return <div className="empty-state"><div className="empty-icon"><CircleHelp size={20}/></div><strong>{title}</strong><span>{text}</span></div> }

export default function App() {
  const previewMode = canUsePreviewMode({ development: import.meta.env.DEV, supabaseConfigured: isSupabaseConfigured, zitadelConfigured: isZitadelConfigured })
  const [session, setSession] = useState(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [authError, setAuthError] = useState('')
  const [zitadelSession, setZitadelSession] = useState(null)
  const [zitadelAccess, setZitadelAccess] = useState(null)
  const [zitadelError, setZitadelError] = useState(() => getLoginErrorMessage(new URLSearchParams(window.location.search).get('auth_error')))
  const [zitadelBusy, setZitadelBusy] = useState(false)
  const [userProfile, setUserProfile] = useState(null)
  const [organization, setOrganization] = useState(null)
  const [active, setActive] = useState('overview')
  const [tasks, setTasks] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-tasks', DEMO_TASKS) : [])
  const [leads, setLeads] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-leads', DEMO_LEADS) : [])
  const [projects, setProjects] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-projects', DEMO_PROJECTS) : [])
  const [defects, setDefects] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-defects', []) : [])
  const [decisions, setDecisions] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-decisions', []) : [])
  const [financeEntries, setFinanceEntries] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-finance', []) : [])
  const [approvalRequests, setApprovalRequests] = useState(() => previewMode ? readPreviewRecords('workspace-hub-preview-approvals', []) : [])
  const [auditEvents, setAuditEvents] = useState([])
  const [assignees, setAssignees] = useState([])
  const [financeAuthorized, setFinanceAuthorized] = useState(true)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [createType, setCreateType] = useState('task')
  const [form, setForm] = useState({})
  const [search, setSearch] = useState('')
  const [mobileNav, setMobileNav] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    const restore = async () => {
      if (isZitadelConfigured) {
        try {
          const value = await getZitadelSession()
          if (!active) return
          setZitadelSession(value?.authenticated ? value : null)
          if (value?.authenticated) {
            const access = await getWorkspaceAccess()
            if (active) setZitadelAccess(access)
          } else if (active) setZitadelAccess({ status: 'unauthenticated' })
        } catch {
          if (active) {
            setZitadelSession(null)
            setZitadelAccess({ status: 'error' })
            setZitadelError('The sign-in service is unavailable. Please retry shortly.')
          }
        }
      } else if (isSupabaseConfigured) {
        try {
          const { data } = await supabase.auth.getSession()
          if (active) setSession(data.session)
        } catch {
          if (active) setAuthError('The sign-in service is unavailable. Please retry shortly.')
        }
      }
      if (active) setAuthLoading(false)
    }
    restore()
    const subscription = !isZitadelConfigured && isSupabaseConfigured ? supabase.auth.onAuthStateChange((_event, nextSession) => setSession(nextSession)).data.subscription : null
    return () => { active = false; subscription?.unsubscribe() }
  }, [])

  useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('auth_error')) return
    url.searchParams.delete('auth_error')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])

  useEffect(() => {
    if (!session?.user) { setUserProfile(null); setOrganization(null); return }
    loadWorkspace()
  }, [session?.user?.id])

  useEffect(() => {
    if (!isZitadelConfigured || !['active', 'basic'].includes(zitadelAccess?.status) || !zitadelSession) return
    const membership = zitadelAccess.memberships?.[0]
    const profile = zitadelAccess.profile || zitadelSession.user || {}
    setUserProfile({
      full_name: profile.displayName || profile.email || 'Synexis user',
      email: typeof profile.email === 'string' ? profile.email : null,
      role: membership?.role || 'user'
    })
    if (!membership) {
      setOrganization(null)
      setTasks([]); setLeads([]); setProjects([]); setDefects([]); setDecisions([])
      setFinanceEntries([]); setApprovalRequests([]); setAuditEvents([]); setAssignees([])
      setFinanceAuthorized(false)
      return
    }
    const org = { id: membership.organizationId, name: membership.organizationName, display_name: membership.organizationName }
    setOrganization(org)
    loadZitadelWorkspace(org.id)
  }, [zitadelAccess, zitadelSession])

  useEffect(() => {
    if (!zitadelSession?.expiresAt) return undefined
    const delay = Math.max(0, new Date(zitadelSession.expiresAt).getTime() - Date.now())
    const timer = window.setTimeout(() => {
      getZitadelSession().then(async (value) => {
        setZitadelSession(value?.authenticated ? value : null)
        if (value?.authenticated) setZitadelAccess(await getWorkspaceAccess())
        else setZitadelAccess({ status: 'unauthenticated' })
      }).catch(() => { setZitadelSession(null); setZitadelAccess({ status: 'error' }) })
    }, delay)
    return () => window.clearTimeout(timer)
  }, [zitadelSession?.expiresAt])

  async function loadWorkspace() {
    setLoadError('')
    setTasks([]); setLeads([]); setProjects([]); setDefects([]); setDecisions([]); setFinanceEntries([]); setApprovalRequests([]); setAuditEvents([])
    const { data: member, error: memberError } = await supabase
      .from('organization_members')
      .select('id, organization_id, full_name, role, organizations(id, name, status)')
      .eq('user_id', session.user.id).eq('is_active', true).limit(1).maybeSingle()
    if (memberError) { setLoadError(memberError.message); return }
    if (!member) { setLoadError('Your account is not linked to a workspace yet. Ask a company administrator to add your membership.'); return }
    setUserProfile(member)
    setOrganization(member.organizations)
    const orgId = member.organization_id
    const results = await Promise.all([
      supabase.from('workspace_tasks').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(100),
      supabase.from('growth_opportunities').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(100),
      supabase.from('workspace_projects').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(100),
      supabase.from('qa_defects').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(100),
      supabase.from('workspace_decisions').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(100),
      supabase.from('finance_entries').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(200),
      supabase.from('workspace_approval_requests').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(100),
    ])
    const failure = results.find(result => result.error)
    if (failure) { setLoadError(failure.error.message); return }
    setTasks(results[0].data || [])
    setLeads(results[1].data || [])
    setProjects(results[2].data || [])
    setDefects(results[3].data || [])
    setDecisions(results[4].data || [])
    setFinanceEntries(results[5].data || [])
    setApprovalRequests(results[6].data || [])
    if (['founder', 'admin', 'partner'].includes(member.role)) {
      const { data: auditData, error: auditError } = await supabase.from('workspace_audit_events').select('*').eq('organization_id', orgId).order('occurred_at', { ascending: false }).limit(100)
      if (!auditError) setAuditEvents(auditData || [])
    }
  }

  async function loadZitadelWorkspace(organizationId) {
    setLoadError('')
    try {
      const api = getWorkspaceApi()
      const results = await Promise.allSettled([
        api.listResource(organizationId, 'projects'),
        api.listResource(organizationId, 'tasks'),
        api.listResource(organizationId, 'opportunities'),
        api.listResource(organizationId, 'finance'),
        api.getAssignees(organizationId)
      ])
      const [projectResponse, taskResponse, opportunityResponse, financeResponse, assigneeResponse] = results
      const financeResult = financeResponse.status === 'fulfilled' ? financeResponse.value : { data: [] }
      const assigneeResult = assigneeResponse.status === 'fulfilled' ? assigneeResponse.value : { assignees: [] }
      setFinanceAuthorized(financeResponse.status === 'fulfilled')
      const failures = results.slice(0, 3).filter(result => result.status === 'rejected')
      if (failures.length === 3 && financeResponse.status === 'rejected') throw failures[0].reason
      const projectResult = projectResponse.status === 'fulfilled' ? projectResponse.value : { data: [] }
      const taskResult = taskResponse.status === 'fulfilled' ? taskResponse.value : { data: [] }
      const opportunityResult = opportunityResponse.status === 'fulfilled' ? opportunityResponse.value : { data: [] }
      const names = new Map((assigneeResult.assignees || []).map(person => [person.subject, person.display_name || person.subject]))
      const projectRows = (projectResult.data || []).map(row => ({ ...row, owner_name: names.get(row.owner_subject) || '' }))
      const taskRows = (taskResult.data || []).map(row => ({ ...row, owner_name: names.get(row.assignee_subject) || '' }))
      const opportunityRows = (opportunityResult.data || []).map(row => ({ ...row, organization: row.organization_name, owner_name: names.get(row.owner_subject) || '' }))
      setProjects(projectRows); setTasks(taskRows); setLeads(opportunityRows)
      setFinanceEntries(financeResult.data || []); setAssignees(assigneeResult.assignees || [])
      if (['organization_admin'].includes(zitadelAccess?.memberships?.find(item => item.organizationId === organizationId)?.role)) {
        try { setAuditEvents((await api.getAuditEvents(organizationId)).events || []) } catch { setAuditEvents([]) }
      } else setAuditEvents([])
      setDefects([]); setDecisions([]); setApprovalRequests([])
    } catch (error) {
      setLoadError(error.status === 403 ? 'Your role does not have permission to load one or more workspace modules.' : 'Workspace records could not be loaded. Retry after the API is available.')
    }
  }

  async function signIn(event) {
    event.preventDefault(); setBusy(true); setAuthError('')
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
    if (error) setAuthError(error.message)
    setBusy(false)
  }
  async function signOut() { await supabase.auth.signOut(); setSession(null) }
  async function signOutZitadel() {
    setZitadelBusy(true); setZitadelError('')
    try { await beginZitadelLogout() } catch { setZitadelError('Could not sign out from ZITADEL. Please retry.'); setZitadelBusy(false) }
  }
  function openCreate(type) {
    setCreateType(type); setNotice(''); setLoadError('')
    setForm(type === 'task'
      ? { title: '', description: '', department: 'IT & quality', priority: 'medium', status: 'todo', due_date: '', owner_name: '', assignee_subject: '' }
      : type === 'lead'
        ? { organization: '', contact_name: '', segment: 'Education', stage: 'new', next_follow_up: '', notes: '', owner_name: '', owner_subject: '' }
        : type === 'decision'
          ? { title: '', description: '', status: 'open', due_date: '', owner_name: '' }
          : type === 'project'
            ? { title: '', description: '', status: 'planning', progress: 0, owner_name: '', owner_subject: '', start_date: '', due_date: '' }
            : type === 'finance'
              ? { title: '', entry_type: 'expense', amount: '', currency: 'BWP', status: 'open', due_date: '', counterparty: '', notes: '' }
              : { title: '', description: '', status: 'open', severity: 'medium', owner_name: '' })
    setShowCreate(true)
  }
  async function submitCreate(event) {
    event.preventDefault()
    if (isZitadelConfigured) {
      if (!organization?.id || zitadelAccess?.status !== 'active') {
        setLoadError('An active organization membership is required before saving workspace records.')
        return
      }
      setBusy(true); setLoadError('')
      const resource = createType === 'task' ? 'tasks' : createType === 'lead' ? 'opportunities' : createType === 'project' ? 'projects' : createType === 'finance' ? 'finance' : null
      if (!resource) {
        setLoadError('This module is not yet connected to the shared Workspace Hub API.')
        setBusy(false)
        return
      }
      const payload = createType === 'task'
        ? { title: form.title, description: form.description, department: form.department, priority: form.priority, status: form.status, due_date: form.due_date || null, assignee_subject: form.assignee_subject || null }
        : createType === 'lead'
          ? { organization_name: form.organization, contact_name: form.contact_name || null, segment: form.segment, stage: form.stage, next_follow_up: form.next_follow_up || null, notes: form.notes || null, owner_subject: form.owner_subject || null }
          : createType === 'project'
            ? { title: form.title, description: form.description || null, status: form.status, progress: form.progress, start_date: form.start_date || null, due_date: form.due_date || null, owner_subject: form.owner_subject || null }
            : { title: form.title, entry_type: form.entry_type, amount: form.amount, currency: form.currency, status: form.status, due_date: form.due_date || null, counterparty: form.counterparty || null, notes: form.notes || null }
      try {
        await getWorkspaceApi().createResource(organization.id, resource, payload)
        setShowCreate(false); setNotice('Record saved to the shared workspace.')
        await loadZitadelWorkspace(organization.id)
      } catch (error) {
        setLoadError(error.status === 403 ? 'Your membership does not have permission to create this record.' : error.code === 'version_conflict' ? 'This record changed. Reload and try again.' : 'The record could not be saved. Check the fields and try again.')
      } finally { setBusy(false) }
      return
    }
    if (isSupabaseConfigured && (!session || !organization)) {
      setLoadError('Your account must be linked to the company workspace before you can save records.')
      return
    }
    if (!isSupabaseConfigured) {
      const item = { ...form, id: 'local-' + Date.now(), created_at: new Date().toISOString(), owner_name: userProfile?.full_name || 'Preview user' }
      if (createType === 'task') setTasks(current => [item, ...current])
      if (createType === 'lead') setLeads(current => [item, ...current])
      if (createType === 'decision') setDecisions(current => [item, ...current])
      if (createType === 'project') setProjects(current => [item, ...current])
      if (createType === 'defect') setDefects(current => [item, ...current])
      if (createType === 'finance') setFinanceEntries(current => [item, ...current])
      setShowCreate(false); setNotice('Saved in this browser only. These changes are not shared with partners.')
      return
    }
    setBusy(true); setLoadError('')
    const table = createType === 'task' ? 'workspace_tasks' : createType === 'lead' ? 'growth_opportunities' : createType === 'decision' ? 'workspace_decisions' : createType === 'project' ? 'workspace_projects' : createType === 'finance' ? 'finance_entries' : 'qa_defects'
    const payload = { ...form, organization_id: organization.id, created_by: session.user.id, owner_name: form.owner_name || userProfile?.full_name || null }
    Object.keys(payload).forEach(key => { if (payload[key] === '') payload[key] = null })
    const { error } = await supabase.from(table).insert(payload)
    if (error) setLoadError(error.message)
    else { setShowCreate(false); setNotice('Record saved.'); await loadWorkspace() }
    setBusy(false)
  }
  async function changeTaskStatus(task, status) {
    if (isZitadelConfigured) {
      if (!organization?.id || !Number.isInteger(task.version)) { setLoadError('This task needs to be reloaded before it can be changed.'); return }
      try {
        const result = await getWorkspaceApi().updateResource(organization.id, 'tasks', task.id, { status, version: task.version })
        setTasks(current => current.map(row => row.id === task.id ? { ...row, ...result.record } : row))
      } catch (error) {
        setLoadError(error.status === 409 ? 'This task changed in another session. Reload the workspace before updating it.' : 'Your task update was not saved.')
      }
      return
    }
    if (DEMO_TASKS.some(row => row.id === task.id) || String(task.id).startsWith('local-') || !isSupabaseConfigured || !session) {
      setTasks(current => current.map(row => row.id === task.id ? { ...row, status } : row)); return
    }
    const { error } = await supabase.from('workspace_tasks').update({ status }).eq('id', task.id)
    if (error) setLoadError(error.message); else setTasks(current => current.map(row => row.id === task.id ? { ...row, status } : row))
  }

  async function updateBusinessRecord(resource, record, patch, setRows) {
    if (!isZitadelConfigured || !organization?.id || !Number.isInteger(record.version)) {
      setLoadError('This record needs to be reloaded before it can be changed.')
      return
    }
    try {
      const result = await getWorkspaceApi().updateResource(organization.id, resource, record.id, { ...patch, version: record.version })
      setRows(current => current.map(row => row.id === record.id ? { ...row, ...result.record } : row))
    } catch (error) {
      setLoadError(error.status === 409 ? 'This record changed in another session. Reload the workspace before updating it.' : error.status === 403 ? 'Your membership does not have permission to edit this record.' : 'The record was not updated.')
    }
  }

  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-tasks', JSON.stringify(tasks)) } catch {} } }, [previewMode, tasks])
  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-leads', JSON.stringify(leads)) } catch {} } }, [previewMode, leads])
  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-projects', JSON.stringify(projects)) } catch {} } }, [previewMode, projects])
  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-defects', JSON.stringify(defects)) } catch {} } }, [previewMode, defects])
  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-decisions', JSON.stringify(decisions)) } catch {} } }, [previewMode, decisions])
  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-finance', JSON.stringify(financeEntries)) } catch {} } }, [previewMode, financeEntries])
  useEffect(() => { if (previewMode) { try { window.localStorage.setItem('workspace-hub-preview-approvals', JSON.stringify(approvalRequests)) } catch {} } }, [previewMode, approvalRequests])

  const activeTasks = tasks.filter(task => task.status !== 'done' && task.status !== 'cancelled')
  const overdue = activeTasks.filter(task => task.due_date && task.due_date < new Date().toISOString().slice(0, 10))
  const openLeads = leads.filter(lead => !['won', 'lost'].includes(lead.stage))
  const followUps = openLeads.filter(lead => lead.next_follow_up && lead.next_follow_up <= new Date().toISOString().slice(0, 10))
  const openDefects = defects.filter(defect => !['closed', 'wont_fix'].includes(defect.status))
  const hasOrganizationMembership = isZitadelConfigured &&
    zitadelAccess?.status === 'active' &&
    (zitadelAccess.memberships?.length || 0) > 0
  const visibleNav = isZitadelConfigured
    ? hasOrganizationMembership
      ? [...NAV.filter(item => ['overview', 'tasks', 'growth', 'finance', 'projects'].includes(item.id)), PROFILE_NAV]
      : [PROFILE_NAV]
    : NAV
  const currentNav = visibleNav.find(item => item.id === active) || visibleNav[0]
  const filteredTasks = useMemo(() => tasks.filter(task => [task.title, task.department, task.priority, task.status, task.owner_name].filter(Boolean).join(' ').toLowerCase().includes(search.toLowerCase())), [tasks, search])

  const workspaceAuthState = getWorkspaceAuthState({
    zitadelConfigured: isZitadelConfigured,
    loading: authLoading,
    session: zitadelSession,
    access: zitadelAccess,
    previewAllowed: previewMode
  })
  if (workspaceAuthState === 'loading') return <div className="loading-screen"><div className="loader-mark"><Zap size={24}/></div><span>Preparing your workspace…</span></div>
  if (isZitadelConfigured && workspaceAuthState === 'sign-in') return <div className="auth-page"><div className="auth-glow"/><div className="auth-card"><div className="brand-symbol"><img src="/Synexis%20Logo%20Extraction(2).png" alt="Synexis Technologies logo" /></div><p className="eyebrow">SYNEXIS TECHNOLOGIES · PRIVATE WORKSPACE</p><h1>Welcome back to Synexis.</h1><p className="muted">Sign in with your Synexis identity to check your workspace access.</p>{zitadelError && <div className="inline-error" role="alert">{zitadelError}</div>}<button type="button" className="button secondary zitadel-button" onClick={() => { try { setZitadelBusy(true); beginZitadelLogin() } catch { setZitadelBusy(false); setZitadelError('ZITADEL login is not configured correctly.') } }} disabled={zitadelBusy}>{zitadelBusy ? 'Opening secure sign-in…' : 'Continue with Synexis ID'} <ArrowRight size={16}/></button><div className="auth-foot"><ShieldCheck size={15}/> ZITADEL · Secure server-side session</div></div></div>
  if (isZitadelConfigured && ['checking-access', 'access-error'].includes(workspaceAuthState)) return <div className="auth-page"><div className="auth-glow"/><div className="auth-card"><div className="brand-symbol"><img src="/Synexis%20Logo%20Extraction(2).png" alt="Synexis Technologies logo" /></div><p className="eyebrow">SYNEXIS TECHNOLOGIES · PRIVATE WORKSPACE</p>{workspaceAuthState === 'checking-access' && <><h1>Checking workspace access…</h1><p className="muted">Your identity is signed in. We are loading your profile and organization memberships.</p></>}{workspaceAuthState === 'access-error' && <><h1>Workspace access unavailable</h1><p className="muted">We could not load your profile. Please retry or contact an administrator.</p>{zitadelError && <div className="inline-error" role="alert">{zitadelError}</div>}</>}<button type="button" className="button secondary zitadel-button" onClick={signOutZitadel} disabled={zitadelBusy}>{zitadelBusy ? 'Signing out…' : 'Sign out'} <LogOut size={16}/></button></div></div>
  if (!isZitadelConfigured && !isSupabaseConfigured && !previewMode) return <div className="auth-page"><div className="auth-glow"/><div className="auth-card"><div className="brand-symbol"><img src="/Synexis%20Logo%20Extraction(2).png" alt="Synexis Technologies logo" /></div><p className="eyebrow">SYNEXIS TECHNOLOGIES · PRIVATE WORKSPACE</p><h1>Sign-in is not configured</h1><p className="muted">This production site cannot load a shared workspace until its authentication service is configured. Browser preview data is disabled.</p></div></div>
  if (!isZitadelConfigured && isSupabaseConfigured && !session) return <div className="auth-page"><div className="auth-glow"/><div className="auth-card"><div className="brand-symbol"><img src="/Synexis%20Logo%20Extraction(2).png" alt="Synexis Technologies logo" /></div><p className="eyebrow">SYNEXIS TECHNOLOGIES · PRIVATE WORKSPACE</p><h1>Welcome back to Synexis.</h1><p className="muted">Sign in to continue to your company's operations hub.</p>{authError && <div className="inline-error">{authError}</div>}{zitadelError && <div className="inline-error">{zitadelError}</div>}{isSupabaseConfigured && <form onSubmit={signIn}><label>Email address<input type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="username" required /></label><label>Password<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required /></label><Button type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} <ArrowRight size={16}/></Button></form>}{isZitadelConfigured && <><button type="button" className="button secondary zitadel-button" onClick={() => { try { beginZitadelLogin() } catch { setZitadelError('ZITADEL login is not configured correctly.') } }} disabled={zitadelBusy}>Continue with Synexis ID</button><div className="auth-foot"><ShieldCheck size={15}/> ZITADEL · Secure server-side session</div></>}{zitadelSession && <div className="oidc-session-note">ZITADEL session restored. Workspace data still uses the existing Supabase integration until the API data migration is complete.<button type="button" onClick={signOutZitadel} disabled={zitadelBusy}>Sign out of ZITADEL</button></div>}</div></div>

  const demo = previewMode
  const pageTitle = currentNav.label
  return <div className="app-shell">
    <aside className={'sidebar ' + (mobileNav ? 'sidebar-open' : '')}>
      <div className="brand"><div className="brand-symbol"><img src="/Synexis%20Logo%20Extraction(2).png" alt="Synexis Technologies logo" /></div><div><strong>SYNEXIS</strong><small>TECHNOLOGIES · WORKSPACE</small></div><button className="mobile-close" onClick={() => setMobileNav(false)}><X size={18}/></button></div>
      <div className="workspace-switch"><div className="org-avatar"><Building2 size={17}/></div><div><strong>{organization?.name || (isZitadelConfigured && !hasOrganizationMembership ? 'Workspace Hub' : 'Synexis Technologies')}</strong><small>{demo ? 'Preview workspace' : isZitadelConfigured && !hasOrganizationMembership ? 'Profile access' : 'Primary workspace'}</small></div><ChevronDown size={15}/></div>
      <div className="nav-scroll">{['WORKSPACE', 'DELIVERY', 'MANAGEMENT', 'ACCOUNT'].map(group => { const items = visibleNav.filter(item => item.group === group); return items.length ? <div className="nav-group" key={group}><p>{group}</p>{items.map(item => { const Icon = item.icon; return <button key={item.id} className={'nav-item ' + (currentNav.id === item.id ? 'active' : '')} onClick={() => { setActive(item.id); setMobileNav(false); setSearch('') }}><Icon size={17}/><span>{item.label}</span>{item.id === 'tasks' && activeTasks.length > 0 && <small>{activeTasks.length}</small>}</button> })}</div> : null })}</div>
      <div className="sidebar-bottom"><div className="help-card"><div className="help-icon"><ShieldCheck size={17}/></div><strong>One team. Clear ownership.</strong><p>Keep work, decisions and delivery visible to the partners.</p></div><button className="nav-item" onClick={() => setNotice('Synexis workspace settings will be enabled after company setup.')}><Settings2 size={17}/><span>Workspace settings</span></button><div className="user-card"><div className="avatar">{initials(userProfile?.full_name || 'Cipher')}</div><div className="user-meta"><strong>{userProfile?.full_name || 'Partner preview'}</strong><small>{titleCase(userProfile?.role || 'preview mode')}</small></div>{session ? <button className="icon-button" onClick={signOut} title="Sign out of Supabase"><LogOut size={16}/></button> : <span className="demo-dot" title="Preview mode"/>}{zitadelSession && <button className="icon-button" onClick={signOutZitadel} disabled={zitadelBusy} title="Sign out of Synexis ID"><LogOut size={16}/></button>}</div></div>
    </aside>
    {mobileNav && <button className="mobile-scrim" onClick={() => setMobileNav(false)} aria-label="Close navigation"/>}
    <main className="main-area">
      <header className="topbar"><div className="topbar-left"><button className="mobile-menu icon-button" onClick={() => setMobileNav(true)}><Menu size={19}/></button><div className="breadcrumbs"><span>Workspace</span><span className="crumb-slash">/</span><strong>{pageTitle}</strong></div></div><div className="topbar-right">{demo && <Badge tone="warning">Preview mode</Badge>}<button className="icon-button notification-button" onClick={() => setNotice('You are all caught up. Notifications will appear here as workflows go live.')} aria-label="Notifications"><Bell size={18}/><i/></button><div className="top-avatar">{initials(userProfile?.full_name || 'CP')}</div></div></header>
      <div className="page-content">
        {loadError && <div className="notice error-notice"><span>{loadError}</span><button onClick={() => setLoadError('')}><X size={15}/></button></div>}
        {notice && <div className="notice"><CheckCircle2 size={16}/><span>{notice}</span><button onClick={() => setNotice('')}><X size={15}/></button></div>}
        {demo && <div className="preview-banner"><Zap size={16}/><div><strong>You're viewing a working preview</strong><span>Preview records stay in this browser only. They are not shared with partners; connect your separate company account later for secure shared data.</span></div><button onClick={() => setNotice('Shared sign-in and multi-device records will be enabled after the new company’s separate database account is connected.')}>Setup guide <ArrowRight size={14}/></button></div>}
        {currentNav.id === 'profile' && <ProfilePage profile={zitadelAccess?.profile || zitadelSession?.user} memberships={zitadelAccess?.memberships || []}/>}
        {currentNav.id === 'overview' && <Overview tasks={tasks} activeTasks={activeTasks} overdue={overdue} openLeads={openLeads} followUps={followUps} projects={projects} openDefects={openDefects} decisions={decisions} onCreate={openCreate} onNavigate={setActive} onTaskStatus={changeTaskStatus} showLegacyModules={!isZitadelConfigured}/>}
        {currentNav.id === 'tasks' && <TasksPage tasks={filteredTasks} search={search} setSearch={setSearch} onCreate={() => openCreate('task')} onStatus={changeTaskStatus}/>}
        {currentNav.id === 'growth' && <GrowthPage leads={leads} onCreate={() => openCreate('lead')} onStage={(record, stage) => updateBusinessRecord('opportunities', record, { stage }, setLeads)} />}
        {currentNav.id === 'finance' && <FinancePage entries={financeEntries} onCreate={() => openCreate('finance')} onStatus={(record, status) => updateBusinessRecord('finance', record, { status }, setFinanceEntries)} canManage={['organization_admin','finance_manager'].includes(userProfile?.role)} authorized={financeAuthorized} />}
        {currentNav.id === 'projects' && <ProjectsPage projects={projects} onCreate={() => openCreate('project')} onStatus={(record, status) => updateBusinessRecord('projects', record, { status }, setProjects)} />}
        {currentNav.id === 'qa' && <QaPage defects={defects} onCreate={() => openCreate('defect')} />}
        {currentNav.id === 'decisions' && <DecisionsPage decisions={decisions} onCreate={() => openCreate('decision')} />}
        {currentNav.id === 'governance' && <GovernancePage requests={approvalRequests} events={auditEvents} role={userProfile?.role || 'preview'} currentUserId={session?.user?.id} onRefresh={loadWorkspace} onRequests={setApprovalRequests} onNotice={setNotice} onError={setLoadError} organization={organization} session={session} />}
      </div>
      <footer className="app-footer"><span>Synexis Technologies <span className="footer-dot">•</span> Beyond the Expected.</span><span>{demo ? 'Browser-local preview · Not shared' : organization?.name || 'Workspace'} <span className="footer-dot">•</span> <ShieldCheck size={13}/> Private workspace</span></footer>
    </main>
    {showCreate && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setShowCreate(false) }}><form className="modal" onSubmit={submitCreate}><div className="modal-head"><div><p className="eyebrow">ADD TO WORKSPACE</p><h2>{createType === 'task' ? 'Create a task' : createType === 'lead' ? 'Add an opportunity' : createType === 'decision' ? 'Record a decision' : createType === 'project' ? 'Create a project' : createType === 'finance' ? 'Add a finance record' : 'Log a QA defect'}</h2></div><button type="button" className="icon-button" onClick={() => setShowCreate(false)}><X size={18}/></button></div>
      <label>{createType === 'lead' ? 'Organisation / opportunity name' : 'Title'}<input autoFocus value={form.title ?? form.organization ?? ''} onChange={event => setForm(current => ({ ...current, [createType === 'lead' ? 'organization' : 'title']: event.target.value }))} required /></label>
      {createType === 'lead' && <><label>Contact / context<input value={form.contact_name || ''} onChange={event => setForm(current => ({ ...current, contact_name: event.target.value }))} placeholder="Person, school, or next step"/></label><div className="form-grid"><label>Business line<select value={form.segment} onChange={event => setForm(current => ({ ...current, segment: event.target.value }))}><option>Education</option><option>Software testing</option><option>Software development</option><option>Other</option></select></label><label>Pipeline stage<select value={form.stage} onChange={event => setForm(current => ({ ...current, stage: event.target.value }))}>{['new','contacted','meeting_booked','proposal_sent','won','lost'].map(value => <option value={value} key={value}>{titleCase(value)}</option>)}</select></label></div><label>Next follow-up<input type="date" value={form.next_follow_up || ''} onChange={event => setForm(current => ({ ...current, next_follow_up: event.target.value }))}/></label>{isZitadelConfigured ? <label>Owner<select value={form.owner_subject} onChange={event => setForm(current => ({ ...current, owner_subject: event.target.value }))}><option value="">Unassigned</option>{assignees.map(person => <option key={person.subject} value={person.subject}>{person.display_name || person.subject}</option>)}</select></label> : <label>Owner<input value={form.owner_name || ''} onChange={event => setForm(current => ({ ...current, owner_name: event.target.value }))} placeholder="Cipher, Shelton, or partner"/></label>}</>}
      {createType === 'task' && <><label>Description<textarea rows="3" value={form.description || ''} onChange={event => setForm(current => ({ ...current, description: event.target.value }))} placeholder="What needs to be done and what does done look like?"/></label><div className="form-grid"><label>Department<select value={form.department} onChange={event => setForm(current => ({ ...current, department: event.target.value }))}><option>IT & quality</option><option>Growth & marketing</option><option>Management</option><option>Finance & administration</option><option>Operations</option></select></label><label>Priority<select value={form.priority} onChange={event => setForm(current => ({ ...current, priority: event.target.value }))}><option>low</option><option>medium</option><option>high</option><option>urgent</option></select></label></div><div className="form-grid"><label>Status<select value={form.status} onChange={event => setForm(current => ({ ...current, status: event.target.value }))}><option value="todo">To do</option><option value="in_progress">In progress</option><option value="blocked">Blocked</option><option value="done">Done</option></select></label><label>Due date<input type="date" value={form.due_date || ''} onChange={event => setForm(current => ({ ...current, due_date: event.target.value }))}/></label></div>{isZitadelConfigured ? <label>Assignee<select value={form.assignee_subject} onChange={event => setForm(current => ({ ...current, assignee_subject: event.target.value }))}><option value="">Unassigned</option>{assignees.map(person => <option key={person.subject} value={person.subject}>{person.display_name || person.subject}</option>)}</select></label> : <label>Owner<input value={form.owner_name || ''} onChange={event => setForm(current => ({ ...current, owner_name: event.target.value }))} placeholder="Person responsible"/></label>}</>}
      {createType === 'project' && <><label>Project description<textarea rows="3" value={form.description || ''} onChange={event => setForm(current => ({ ...current, description: event.target.value }))} placeholder="Outcome, scope and what delivery should achieve"/></label><div className="form-grid"><label>Status<select value={form.status} onChange={event => setForm(current => ({ ...current, status: event.target.value }))}><option value="planning">Planning</option><option value="in_progress">In progress</option><option value="blocked">Blocked</option><option value="done">Done</option><option value="cancelled">Cancelled</option></select></label><label>Progress (%)<input type="number" min="0" max="100" value={form.progress} onChange={event => setForm(current => ({ ...current, progress: Number(event.target.value) }))}/></label></div><div className="form-grid"><label>Start date<input type="date" value={form.start_date || ''} onChange={event => setForm(current => ({ ...current, start_date: event.target.value }))}/></label><label>Due date<input type="date" value={form.due_date || ''} onChange={event => setForm(current => ({ ...current, due_date: event.target.value }))}/></label></div>{isZitadelConfigured ? <label>Owner<select value={form.owner_subject} onChange={event => setForm(current => ({ ...current, owner_subject: event.target.value }))}><option value="">Unassigned</option>{assignees.map(person => <option key={person.subject} value={person.subject}>{person.display_name || person.subject}</option>)}</select></label> : <label>Owner<input value={form.owner_name || ''} onChange={event => setForm(current => ({ ...current, owner_name: event.target.value }))} placeholder="Partner responsible"/></label>}</>}
      {createType === 'decision' && <><label>Decision details<textarea rows="3" value={form.description || ''} onChange={event => setForm(current => ({ ...current, description: event.target.value }))} placeholder="Context, options and agreed outcome"/></label><label>Review date<input type="date" value={form.due_date || ''} onChange={event => setForm(current => ({ ...current, due_date: event.target.value }))}/></label>{isZitadelConfigured ? <label>Owner<select value={form.owner_subject} onChange={event => setForm(current => ({ ...current, owner_subject: event.target.value }))}><option value="">Unassigned</option>{assignees.map(person => <option key={person.subject} value={person.subject}>{person.display_name || person.subject}</option>)}</select></label> : <label>Owner<input value={form.owner_name || ''} onChange={event => setForm(current => ({ ...current, owner_name: event.target.value }))} placeholder="Partner responsible"/></label>}</>}
      {createType === 'finance' && <><label>Record title<input value={form.title || ''} onChange={event => setForm(current => ({ ...current, title: event.target.value }))} required placeholder="e.g. Hosting invoice, launch budget"/></label><div className="form-grid"><label>Type<select value={form.entry_type} onChange={event => setForm(current => ({ ...current, entry_type: event.target.value, status: event.target.value === 'budget' ? 'draft' : 'open' }))}><option value="budget">Budget</option><option value="expense">Expense</option><option value="invoice">Invoice to collect</option><option value="income">Income received</option></select></label><label>Amount<input type="number" min="0.01" step="0.01" value={form.amount} onChange={event => setForm(current => ({ ...current, amount: event.target.value }))} required/></label></div><div className="form-grid"><label>Currency<select value={form.currency} onChange={event => setForm(current => ({ ...current, currency: event.target.value }))}><option value="BWP">BWP — Botswana pula</option><option value="USD">USD — US dollar</option></select></label><label>Status<select value={form.status} onChange={event => setForm(current => ({ ...current, status: event.target.value }))}>{(form.entry_type === 'budget' ? ['draft','approved','closed'] : ['open','paid','overdue','cancelled']).map(value => <option value={value} key={value}>{titleCase(value)}</option>)}</select></label></div><label>Client / supplier / budget owner<input value={form.counterparty || ''} onChange={event => setForm(current => ({ ...current, counterparty: event.target.value }))} placeholder="Optional"/></label><label>Due date<input type="date" value={form.due_date || ''} onChange={event => setForm(current => ({ ...current, due_date: event.target.value }))}/></label><label>Notes<textarea rows="2" value={form.notes || ''} onChange={event => setForm(current => ({ ...current, notes: event.target.value }))} placeholder="Purpose, payment reference, or context"/></label></>}
      {createType === 'defect' && <><label>Description<textarea rows="3" value={form.description || ''} onChange={event => setForm(current => ({ ...current, description: event.target.value }))} required placeholder="Steps to reproduce, expected vs actual behaviour"/></label><div className="form-grid"><label>Severity<select value={form.severity} onChange={event => setForm(current => ({ ...current, severity: event.target.value }))}><option>low</option><option>medium</option><option>high</option><option>critical</option></select></label><label>Status<select value={form.status} onChange={event => setForm(current => ({ ...current, status: event.target.value }))}><option>open</option><option>triaged</option><option>in_progress</option><option>fixed</option><option>retest</option><option>closed</option></select></label></div><label>Owner<input value={form.owner_name || ''} onChange={event => setForm(current => ({ ...current, owner_name: event.target.value }))} placeholder="Person responsible for the fix"/></label></>}
      <div className="modal-actions"><Button type="button" variant="secondary" onClick={() => setShowCreate(false)}>Cancel</Button><Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save record'} <ArrowRight size={15}/></Button></div>
    </form></div>}
  </div>
}

function PageHeader({ eyebrow, title, subtitle, action }) { return <div className="page-header"><div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p className="muted">{subtitle}</p></div>{action}</div> }
function ProfilePage({ profile, memberships }) {
  const hasEmail = typeof profile?.email === 'string'
  return <><PageHeader eyebrow="YOUR ACCOUNT" title="My profile" subtitle="Your profile is based on the verified Synexis identity used for this session."/><section className="panel"><div className="profile-details"><div><span>Display name</span><strong>{profile?.displayName || 'Not provided'}</strong></div><div><span>Email</span><strong>{hasEmail ? profile.email : 'Not provided by your identity provider'}</strong></div><div><span>Email verification</span><strong>{!hasEmail ? 'Not provided by your identity provider' : profile.emailVerified === true ? 'Verified by ZITADEL' : 'Not asserted by ZITADEL'}</strong></div><div><span>Active organization memberships</span><strong>{memberships.length}</strong></div></div>{memberships.length === 0 && <div className="profile-access-note"><ShieldCheck size={17}/><span>You can use your profile while organization access is configured. Company records and administrative functions remain unavailable without an active membership and permission.</span></div>}</section></>
}
function Overview({ tasks, activeTasks, overdue, openLeads, followUps, projects, openDefects, decisions, onCreate, onNavigate, onTaskStatus, showLegacyModules }) {
  const recent = activeTasks.slice(0, 4)
  return <><PageHeader eyebrow="COMPANY PULSE" title="Good work starts with visibility." subtitle="Your shared view of priorities, delivery and the next actions that move the business forward." action={<Button onClick={() => onCreate('task')}><Plus size={16}/> New task</Button>}/>
    <section className="synexis-hero"><div className="hero-orbit hero-orbit-one"/><div className="hero-orbit hero-orbit-two"/><div className="hero-copy"><span className="hero-kicker"><span className="hero-kicker-dot"/> THE NEXT CHAPTER STARTS HERE</span><h2>Beyond the expected<span>.</span></h2><p>One team. Many possibilities. Turn ideas into momentum with a shared view of what matters next.</p><div className="hero-actions"><button className="hero-action-primary" onClick={() => onCreate('task')}><Plus size={15}/> Create a task</button><button className="hero-action-secondary" onClick={() => onNavigate('growth')}>Explore opportunities <ArrowRight size={15}/></button></div></div><div className="hero-emblem"><img src="/Synexis%20Logo%20Extraction(2).png" alt="" /></div><div className="hero-footnote"><span>01 / ALIGN</span><i/><span>02 / BUILD</span><i/><span>03 / GROW</span></div></section>
    <div className="stats-grid"><Stat label="Open tasks" value={activeTasks.length} note={overdue.length ? overdue.length + ' overdue' : 'No overdue tasks'} icon={ListTodo} trend={overdue.length ? 'down' : 'up'}/><Stat label="Active opportunities" value={openLeads.length} note={followUps.length ? followUps.length + ' follow-ups due' : 'Pipeline being built'} icon={Target}/><Stat label="Active projects" value={projects.filter(project => !['done','completed'].includes(project.status)).length} note="Across business lines" icon={FolderKanban}/>{showLegacyModules && <Stat label="Open QA defects" value={openDefects.length} note="Track fixes and retests" icon={ShieldCheck}/> }</div>
    <div className="content-grid"><section className="panel task-panel"><div className="panel-heading"><div><p className="eyebrow">EXECUTION</p><h2>Priority work</h2></div><button className="text-action" onClick={() => onNavigate('tasks')}>View all <ArrowRight size={14}/></button></div>{recent.length ? <div className="task-list">{recent.map(task => <TaskRow key={task.id} task={task} onStatus={onTaskStatus}/>)}</div> : <Empty title="No active tasks" text="Create a task to start coordinating work."/>}</section>
    <section className="panel pulse-panel"><div className="panel-heading"><div><p className="eyebrow">ATTENTION NEEDED</p><h2>Keep an eye on</h2></div><span className="live-indicator"><i/> Live view</span></div><AttentionRow icon={CalendarClock} title="Overdue work" detail={overdue.length ? overdue.length + ' tasks need attention' : 'Nothing overdue right now'} tone={overdue.length ? 'warning' : 'success'}/><AttentionRow icon={Target} title="Follow-ups" detail={followUps.length ? followUps.length + ' opportunities due' : 'No follow-ups due today'} tone={followUps.length ? 'warning' : 'neutral'}/>{showLegacyModules && <><AttentionRow icon={ClipboardCheck} title="QA & testing" detail={openDefects.length ? openDefects.length + ' defects still open' : 'No defects logged'} tone={openDefects.length ? 'warning' : 'success'}/><AttentionRow icon={FileCheck2} title="Partner decisions" detail={decisions.filter(decision => decision.status === 'open').length + ' decisions awaiting closure'} tone="neutral"/></>}</section></div>
    <div className="lower-grid"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">PIPELINE</p><h2>Growth opportunities</h2></div><button className="text-action" onClick={() => onNavigate('growth')}>Open pipeline <ArrowRight size={14}/></button></div>{openLeads.slice(0,3).map(lead => <div className="compact-row" key={lead.id}><div className="row-mark"><Target size={15}/></div><div className="row-main"><strong>{lead.organization || lead.title}</strong><span>{lead.segment || 'General'} · Follow-up {shortDate(lead.next_follow_up)}</span></div><Badge tone={lead.stage === 'won' ? 'success' : 'neutral'}>{titleCase(lead.stage)}</Badge></div>)}{!openLeads.length && <Empty title="Pipeline is ready" text="Add your first opportunity."/>}</section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">DELIVERY</p><h2>Project progress</h2></div><button className="text-action" onClick={() => onNavigate('projects')}>All projects <ArrowRight size={14}/></button></div>{projects.slice(0,3).map(project => <div className="project-row" key={project.id}><div className="project-row-top"><div><strong>{project.title}</strong><span>{project.owner_name || 'Owner to be assigned'} · Due {shortDate(project.due_date)}</span></div><Badge tone={project.status === 'done' ? 'success' : 'neutral'}>{titleCase(project.status)}</Badge></div><div className="progress-track"><span style={{ width: Math.max(0, Math.min(100, Number(project.progress || 0))) + '%' }}/></div></div>)}{!projects.length && <Empty title="No projects yet" text="Projects will appear here when added."/>}</section></div>
  </>
}
function AttentionRow({ icon: Icon, title, detail, tone }) { return <div className="attention-row"><div className={'attention-icon ' + tone}><Icon size={17}/></div><div><strong>{title}</strong><span>{detail}</span></div><ArrowRight size={15} className="attention-arrow"/></div> }
function TaskRow({ task, onStatus }) { return <div className="task-row"><button className={'task-check ' + (task.status === 'done' ? 'checked' : '')} onClick={() => onStatus(task, task.status === 'done' ? 'todo' : 'done')} aria-label="Toggle task completion">{task.status === 'done' && <CheckCircle2 size={15}/>}</button><div className="task-main"><strong>{task.title}</strong><span>{task.department || 'General'} · {task.owner_name || 'Owner unassigned'}</span></div><Badge tone={task.priority === 'urgent' || task.priority === 'high' ? 'warning' : 'neutral'}>{task.priority || 'medium'}</Badge><span className="task-date">{shortDate(task.due_date)}</span></div> }
function TasksPage({ tasks, search, setSearch, onCreate, onStatus }) { return <><PageHeader eyebrow="EXECUTION & ACCOUNTABILITY" title="Tasks & workflow" subtitle="Every task has a clear owner, priority, status and next deadline." action={<Button onClick={onCreate}><Plus size={16}/> New task</Button>}/><section className="panel"><div className="list-toolbar"><div className="search-field"><Search size={16}/><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search tasks, teams or status"/></div><span className="muted small-text">{tasks.length} tasks</span></div>{tasks.length ? <div className="task-list">{tasks.map(task => <TaskRow key={task.id} task={task} onStatus={onStatus}/>)}</div> : <Empty title="No matching tasks" text="Try another search or create a task."/>}</section></> }
function GrowthPage({ leads, onCreate, onStage }) { return <><PageHeader eyebrow="MARKETING & SALES" title="Growth pipeline" subtitle="Track leads from first contact to proposal, conversion and follow-up." action={<Button onClick={onCreate}><Plus size={16}/> Add opportunity</Button>}/><div className="stats-grid three"><Stat label="Total opportunities" value={leads.length} note="Across business lines" icon={Target}/><Stat label="In progress" value={leads.filter(item => !['won','lost'].includes(item.stage)).length} note="Open pipeline" icon={Activity}/><Stat label="Follow-ups due" value={leads.filter(item => item.next_follow_up && item.next_follow_up <= new Date().toISOString().slice(0,10) && !['won','lost'].includes(item.stage)).length} note="Next action needed" icon={CalendarClock}/></div><section className="panel"><div className="panel-heading"><div><p className="eyebrow">OPPORTUNITY REGISTER</p><h2>Prospects & partnerships</h2></div></div>{leads.length ? <div className="table-wrap"><table><thead><tr><th>Opportunity</th><th>Business line</th><th>Stage</th><th>Owner</th><th>Next follow-up</th><th>Contact / context</th></tr></thead><tbody>{leads.map(lead => <tr key={lead.id}><td><strong>{lead.organization || lead.title}</strong></td><td>{lead.segment || 'General'}</td><td><select aria-label={`Stage for ${lead.organization_name}`} value={lead.stage} onChange={event => onStage(lead, event.target.value)}>{['new','contacted','meeting_booked','proposal_sent','won','lost'].map(value => <option value={value} key={value}>{titleCase(value)}</option>)}</select></td><td>{lead.owner_name || 'Unassigned'}</td><td>{shortDate(lead.next_follow_up)}</td><td>{lead.contact_name || lead.notes || '—'}</td></tr>)}</tbody></table></div> : <Empty title="Start building the pipeline" text="Add school-system prospects, QA clients, partnerships or other business opportunities."/>}</section></> }
function FinancePage({ entries, onCreate, onStatus, canManage = true, authorized = true }) {
  if (!authorized) return <><PageHeader eyebrow="FINANCE & CONTROL" title="Finance overview" subtitle="Financial records are restricted to finance-authorized organization roles."/><div className="panel"><Empty title="Finance access required" text="Ask an organization administrator to assign the Finance Viewer or Finance Manager role."/></div></>
  const amountCents = amount => {
    const match = String(amount ?? '0').match(/^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/)
    if (!match) return 0n
    const cents = BigInt(match[2]) * 100n + BigInt((match[3] || '').padEnd(2, '0') || '0')
    return match[1] ? -cents : cents
  }
  const money = (cents, currency = 'BWP') => {
    const negative = cents < 0n
    const absolute = negative ? -cents : cents
    const groupedWhole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(absolute / 100n)
    const fraction = String(absolute % 100n).padStart(2, '0')
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 })
      .formatToParts(negative ? -1 : 1)
      .map(part => part.type === 'integer' ? groupedWhole : part.type === 'fraction' ? fraction : part.type === 'group' ? '' : part.value)
      .join('')
  }
  const sum = rows => rows.reduce((total, row) => total + amountCents(row.amount), 0n)
  const budgets = entries.filter(row => row.entry_type === 'budget' && row.status === 'approved')
  const expenses = entries.filter(row => row.entry_type === 'expense')
  const paidExpenses = expenses.filter(row => row.status === 'paid')
  const paidIncome = entries.filter(row => row.entry_type === 'income' && row.status === 'paid')
  const openInvoices = entries.filter(row => row.entry_type === 'invoice' && !['paid','cancelled'].includes(row.status))
  const currencies = [...new Set(entries.map(row => row.currency || 'BWP'))]
  const oneCurrency = currencies.length <= 1
  const total = rows => oneCurrency ? money(sum(rows), currencies[0] || 'BWP') : 'Multiple currencies'
  return <><PageHeader eyebrow="FINANCE & CONTROL" title="Finance overview" subtitle="Track budgets, expenses, invoices and cash movement. Totals stay separated by currency." action={canManage ? <Button onClick={onCreate}><Plus size={16}/> Add record</Button> : null}/>
    {currencies.length > 1 && <div className="notice"><DollarSign size={16}/><span>Records use multiple currencies. Summary totals are not combined across currencies; review the currency on each record.</span></div>}
    <div className="stats-grid"><Stat label="Approved budgets" value={total(budgets)} note={budgets.length + ' approved records'} icon={DollarSign}/><Stat label="Recorded expenses" value={total(expenses)} note={paidExpenses.length + ' marked paid'} icon={ArrowDownRight}/><Stat label="Invoices outstanding" value={total(openInvoices)} note={openInvoices.length + ' awaiting payment'} icon={CalendarClock}/><Stat label="Cash-basis surplus" value={currencies.length <= 1 ? money(sum(paidIncome) - sum(paidExpenses), currencies[0] || 'BWP') : 'Multiple currencies'} note="Paid income less paid expenses" icon={Activity}/></div>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">FINANCE REGISTER</p><h2>Budgets, bills and income</h2></div><span className="muted small-text">{entries.length} records</span></div>{entries.length ? <div className="table-wrap"><table><thead><tr><th>Record</th><th>Type</th><th>Amount</th><th>Status</th><th>Client / supplier</th><th>Due date</th></tr></thead><tbody>{entries.map(row => <tr key={row.id}><td><strong>{row.title}</strong>{row.notes && <div className="finance-notes">{row.notes}</div>}</td><td>{titleCase(row.entry_type)}</td><td>{money(amountCents(row.amount), row.currency || 'BWP')}</td><td>{canManage ? <select aria-label={`Status for ${row.title}`} value={row.status} onChange={event => onStatus(row, event.target.value)}>{(row.entry_type === 'budget' ? ['draft','approved','closed','cancelled'] : ['open','paid','overdue','closed','cancelled']).map(value => <option value={value} key={value}>{titleCase(value)}</option>)}</select> : <Badge tone={row.status === 'paid' || row.status === 'approved' ? 'success' : row.status === 'overdue' ? 'warning' : 'neutral'}>{titleCase(row.status)}</Badge>}</td><td>{row.counterparty || '—'}</td><td>{shortDate(row.due_date)}</td></tr>)}</tbody></table></div> : <Empty title="Start with your first finance record" text="Add an approved budget, business expense, customer invoice or received income. Keep currencies separate for reliable totals."/>}</section>
    <p className="muted small-text finance-footnote">Planning view only, not an accounting ledger or tax report. Profitability is an indicative cash-basis calculation from records marked paid.</p>
  </>
}
function ProjectsPage({ projects, onCreate, onStatus }) { return <><PageHeader eyebrow="DELIVERY MANAGEMENT" title="Projects" subtitle="Group related work into initiatives, milestones and measurable outcomes." action={<Button onClick={onCreate}><Plus size={16}/> New project</Button>}/><div className="project-cards">{projects.map(project => <div className="panel project-card" key={project.id}><div className="project-card-icon"><BriefcaseBusiness size={19}/></div><select aria-label={`Status for ${project.title}`} value={project.status} onChange={event => onStatus(project, event.target.value)}>{['planning','in_progress','blocked','done','cancelled','archived'].map(value => <option key={value} value={value}>{titleCase(value)}</option>)}</select><h3>{project.title}</h3><p>{project.description || 'A shared initiative tracked by the company partners.'}</p><div className="project-card-meta"><span><Users size={14}/> {project.owner_name || 'Owner to be assigned'}</span><span><CalendarClock size={14}/> {shortDate(project.due_date)}</span></div><div className="progress-track"><span style={{ width: Math.max(0, Math.min(100, Number(project.progress || 0))) + '%' }}/></div><small>{Number(project.progress || 0)}% complete</small></div>)}{!projects.length && <div className="panel"><Empty title="Your project space is ready" text="Create your first project to coordinate milestones and delivery." /></div>}</div></> }
function QaPage({ defects, onCreate }) { return <><PageHeader eyebrow="QUALITY ENGINEERING" title="Quality assurance" subtitle="Record defects, manage retesting and protect the quality of every delivery." action={<Button onClick={onCreate}><Plus size={16}/> Log defect</Button>}/><div className="stats-grid three"><Stat label="Open defects" value={defects.filter(item => !['closed','wont_fix'].includes(item.status)).length} note="Awaiting resolution" icon={ShieldCheck}/><Stat label="High / critical" value={defects.filter(item => ['high','critical'].includes(item.severity) && !['closed','wont_fix'].includes(item.status)).length} note="Prioritise these" icon={Activity}/><Stat label="Ready to retest" value={defects.filter(item => item.status === 'retest').length} note="Verification required" icon={ClipboardCheck}/></div><section className="panel"><div className="panel-heading"><div><p className="eyebrow">DEFECT REGISTER</p><h2>Issues & fixes</h2></div></div>{defects.length ? <div className="table-wrap"><table><thead><tr><th>Defect</th><th>Severity</th><th>Status</th><th>Owner</th><th>Description</th></tr></thead><tbody>{defects.map(item => <tr key={item.id}><td><strong>{item.title}</strong></td><td><Badge tone={['high','critical'].includes(item.severity) ? 'warning' : 'neutral'}>{titleCase(item.severity)}</Badge></td><td>{titleCase(item.status)}</td><td>{item.owner_name || 'Unassigned'}</td><td>{item.description || '—'}</td></tr>)}</tbody></table></div> : <Empty title="No defects logged" text="Log and track defects from testing through fix verification."/>}</section></> }
function DecisionsPage({ decisions, onCreate }) { return <><PageHeader eyebrow="PARTNER GOVERNANCE" title="Decisions & approvals" subtitle="Record important decisions, owners and follow-through so agreements don't get lost in chats." action={<Button onClick={onCreate}><Plus size={16}/> Record decision</Button>}/><section className="panel">{decisions.length ? decisions.map(item => <div className="decision-row" key={item.id}><div className="decision-mark"><FileCheck2 size={17}/></div><div className="row-main"><strong>{item.title}</strong><span>{item.description || 'No decision notes yet'} · Owner {item.owner_name || 'Unassigned'} · Review {shortDate(item.due_date)}</span></div><Badge tone={item.status === 'approved' || item.status === 'closed' ? 'success' : 'neutral'}>{titleCase(item.status)}</Badge></div>) : <Empty title="Keep partner decisions documented" text="Record the decision, reasoning and follow-up date for important company choices."/>}</section></> }


function GovernancePage({ requests, events, role, onRefresh, onRequests, onNotice, onError, organization, session }) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [requestType, setRequestType] = useState('other')
  const [saving, setSaving] = useState(false)
  const [reviewNotes, setReviewNotes] = useState({})
  const canReview = !isSupabaseConfigured || ['founder', 'admin', 'partner'].includes(role)
  const pending = requests.filter(item => item.status === 'pending')
  async function submitRequest(event) {
    event.preventDefault()
    if (!title.trim()) return
    setSaving(true)
    const payload = {
      title: title.trim(),
      description: description.trim() || null,
      request_type: requestType,
      status: 'pending',
      context: {},
    }
    if (!isSupabaseConfigured) {
      const item = { ...payload, id: 'preview-' + Date.now(), requested_by: 'preview-user', created_at: new Date().toISOString() }
      onRequests([item, ...requests])
      onNotice('Approval request saved in this browser only; no partner has been notified.')
      setTitle(''); setDescription('')
      setSaving(false)
      return
    }
    if (!session?.user || !organization?.id) {
      onError('Sign in and join the company workspace before creating an approval request.')
      setSaving(false)
      return
    }
    const { error } = await supabase.from('workspace_approval_requests').insert({
      ...payload, organization_id: organization.id, requested_by: session.user.id,
    })
    if (error) onError(error.message)
    else {
      setTitle(''); setDescription('')
      onNotice('Approval request submitted.')
      await onRefresh()
    }
    setSaving(false)
  }
  async function reviewRequest(item, decision) {
    if (!canReview) return
    if (!isSupabaseConfigured) {
      if (item.requested_by === 'preview-user') {
        onError('Preview mode uses one simulated identity, so a requester cannot review their own request. Use separate authenticated partner accounts to test approvals.')
        return
      }
      const updated = requests.map(row => row.id === item.id ? { ...row, status: decision, reviewed_by: 'preview-reviewer', reviewed_at: new Date().toISOString(), reviewer_note: reviewNotes[item.id] || null } : row)
      onRequests(updated)
      onNotice('Preview approval updated locally only.')
      return
    }
    if (!session?.user?.id) return
    if (item.requested_by === session.user.id) {
      onError('You cannot approve or reject a request you submitted.')
      return
    }
    const { error } = await supabase.rpc('review_workspace_approval', {
      request_id: item.id, decision, note: reviewNotes[item.id] || null,
    })
    if (error) onError(error.message)
    else { onNotice('Request ' + decision + '.'); await onRefresh() }
  }
  return <>
    <PageHeader eyebrow="SECURITY & GOVERNANCE" title="Approvals & audit" subtitle="Route sensitive decisions through partner review and inspect recorded workspace activity." />
    <div className="notice"><ShieldCheck size={16}/><span>Governance controls are being introduced. Preview requests are local-only; connected requests require the governance migration to be applied to the company's separate database.</span></div>
    <div className="stats-grid three">
      <Stat label="Pending requests" value={pending.length} note="Awaiting partner review" icon={ClipboardList}/>
      <Stat label="Reviewed requests" value={requests.filter(item => ['approved','rejected'].includes(item.status)).length} note="Approved or rejected" icon={CheckCircle2}/>
      <Stat label="Audit events" value={events.length} note={canReview ? 'Latest events visible to managers' : 'Manager access required'} icon={History}/>
    </div>
    <div className="content-grid">
      <section className="panel">
        <div className="panel-heading"><div><p className="eyebrow">REQUEST REVIEW</p><h2>Approval queue</h2></div><Badge>{pending.length} pending</Badge></div>
        {requests.length ? <div className="decision-list">{requests.map(item => <div className="decision-row" key={item.id}>
          <div className="decision-mark"><ClipboardList size={17}/></div>
          <div className="row-main"><strong>{item.title}</strong><span>{titleCase(item.request_type)} · Requested {shortDate((item.created_at || '').slice(0,10))} · {item.description || 'No additional context'}</span>
            {item.status === 'pending' && canReview && <><textarea rows="2" value={reviewNotes[item.id] || ''} onChange={event => setReviewNotes(current => ({ ...current, [item.id]: event.target.value }))} placeholder="Optional reviewer note"/><div className="inline-actions"><Button variant="secondary" onClick={() => reviewRequest(item, 'rejected')}>Reject</Button><Button onClick={() => reviewRequest(item, 'approved')}>Approve <CheckCircle2 size={14}/></Button></div></>}
          </div><Badge tone={item.status === 'approved' ? 'success' : item.status === 'rejected' ? 'warning' : 'neutral'}>{titleCase(item.status)}</Badge>
        </div>)}</div> : <Empty title="No approval requests yet" text="Create a request for a purchase, finance decision, access change, deployment or external communication." />}
      </section>
      <section className="panel">
        <div className="panel-heading"><div><p className="eyebrow">NEW REQUEST</p><h2>Ask for approval</h2></div></div>
        <form className="stack-form" onSubmit={submitRequest}>
          <label>Request title<input value={title} onChange={event => setTitle(event.target.value)} required placeholder="e.g. Approve software subscription"/></label>
          <label>Request category<select value={requestType} onChange={event => setRequestType(event.target.value)}><option value="finance">Finance</option><option value="external_message">External message</option><option value="access_change">Access change</option><option value="purchase">Purchase</option><option value="deployment">Deployment</option><option value="data_change">Data change</option><option value="other">Other</option></select></label>
          <label>Context and justification<textarea rows="4" value={description} onChange={event => setDescription(event.target.value)} placeholder="Why is approval needed? Include cost or impact where relevant."/></label>
          <Button type="submit" disabled={saving}>{saving ? 'Submitting…' : 'Submit for review'} <ArrowRight size={15}/></Button>
        </form>
      </section>
    </div>
    <section className="panel">
      <div className="panel-heading"><div><p className="eyebrow">ACTIVITY HISTORY</p><h2>Audit trail</h2></div><Badge>{events.length} events</Badge></div>
      {canReview ? events.length ? <div className="table-wrap"><table><thead><tr><th>Time</th><th>Action</th><th>Area</th><th>Record</th><th>Changed fields</th></tr></thead><tbody>{events.map(event => <tr key={event.id}><td>{event.occurred_at ? new Date(event.occurred_at).toLocaleString() : '—'}</td><td>{titleCase(event.action)}</td><td>{titleCase(event.table_name)}</td><td>{event.record_id || '—'}</td><td>{Array.isArray(event.changed_fields) && event.changed_fields.length ? event.changed_fields.join(', ') : 'Record created/deleted'}</td></tr>)}</tbody></table></div> : <Empty title="No audit events visible" text={isSupabaseConfigured ? 'Events appear after the governance migration is applied and tracked records change.' : 'Preview mode does not generate database audit events. Connect the separate company database after review.'}/> : <Empty title="Manager access required" text="Only founder, admin and partner roles can view audit history under the current permission model."/>}
    </section>
  </>
}
