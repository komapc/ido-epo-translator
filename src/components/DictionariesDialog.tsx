import { useState, useEffect, useRef } from 'react'
import { X, ExternalLink, GitPullRequest, Hammer, CheckCircle, AlertCircle, RefreshCw } from 'lucide-react'

interface RepoInfo {
    label: string
    owner: string
    repo: string
    version?: string | null
    buildDate?: string | null
    lastCommitDate?: string | null
    currentHash?: string | null
    latestHash?: string | null
    lastBuiltHash?: string | null
    needsPull: boolean
    needsBuild: boolean
    isUpToDate: boolean
    githubUrl: string
}

interface DictionariesDialogProps {
    isOpen: boolean
    onClose: () => void
}

type RepoOperation = 'idle' | 'pulling' | 'building' | 'success' | 'error'

interface RepoStatus {
    pullStatus: RepoOperation
    buildStatus: RepoOperation
    pullMessage?: string
    buildMessage?: string
    buildLog?: string
}

interface VortaroStats {
    totalEntries: number
    sourceStats: Record<string, number>
    lastUpdated: string | null
    version: string | null
}

const ADMIN_TOKEN_KEY = 'adminToken'

const BUILD_POLL_MS = 5000
const BUILD_POLL_LIMIT_MS = 45 * 60 * 1000
// The box swaps hard during a build, so a few failed polls prove nothing.
const BUILD_POLL_MAX_FAILURES = 12

// Admin routes require the ADMIN_PASSWORD configured on the Pages project.
// Ask once per tab; forget it if the worker rejects it.
const adminFetch = async (path: string, body?: unknown): Promise<Response> => {
    let token = ''
    try { token = sessionStorage.getItem(ADMIN_TOKEN_KEY) || '' } catch { }
    if (!token) {
        token = window.prompt('Admin password') || ''
        if (!token) throw new Error('Admin password required')
        try { sessionStorage.setItem(ADMIN_TOKEN_KEY, token) } catch { }
    }
    const res = await fetch(path, body === undefined
        ? { headers: { 'Authorization': `Bearer ${token}` } }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify(body)
        })
    if (res.status === 401) {
        try { sessionStorage.removeItem(ADMIN_TOKEN_KEY) } catch { }
    }
    return res
}

// Cloudflare timeouts and other gateway failures come back as HTML, not JSON.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- arbitrary JSON from the admin API
const readJson = async (res: Response): Promise<any> => {
    const text = await res.text()
    try {
        return JSON.parse(text)
    } catch {
        throw new Error(`Server returned HTTP ${res.status} with a non-JSON response`)
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- arbitrary JSON from the admin API
const describeFailure = (res: Response, data: any, fallback: string): string => {
    if (res.status === 401) return 'Wrong admin password'
    const main = data?.error || fallback
    const extra = data?.hint || data?.details
    return extra ? `${main}: ${extra}` : main
}

const describeException = (error: unknown): string => {
    // fetch() rejects with a TypeError only when no response arrived at all.
    if (error instanceof TypeError) return 'Network error: could not reach the server'
    return error instanceof Error ? error.message : 'Unexpected error'
}

const DictionariesDialog = ({ isOpen, onClose }: DictionariesDialogProps) => {
    const [repos, setRepos] = useState<RepoInfo[]>([])
    const [loading, setLoading] = useState(false)
    const [repoStatuses, setRepoStatuses] = useState<Record<string, RepoStatus>>({})
    const [vortaroStats, setVortaroStats] = useState<VortaroStats | null>(null)
    const dialogRef = useRef<HTMLDivElement>(null)
    const mountedRef = useRef(true)

    useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
    }, [])

    const fetchRepos = async () => {
        setLoading(true)
        try {
            const res = await fetch('/api/versions')
            const data = await res.json()

            if (Array.isArray(data?.repos)) {
                setRepos(data.repos)
            }
        } catch (error) {
            console.error('Failed to fetch repositories:', error)
        } finally {
            setLoading(false)
        }
    }

    const fetchVortaroStats = async () => {
        // Pull the published vortaro dictionary metadata directly from
        // the static-hosted Cloudflare Pages deploy. Contains source_stats.
        try {
            const res = await fetch('https://vortaro.lipu.dev/dictionary.json', {
                cache: 'no-cache',
            })
            if (!res.ok) return
            const data = await res.json()
            const meta = data?.metadata
            if (!meta) return
            setVortaroStats({
                totalEntries: meta.total_unique_ido_words ?? 0,
                sourceStats: meta.source_stats ?? {},
                lastUpdated: meta.last_updated ?? null,
                version: meta.version ?? null,
            })
        } catch (e) {
            console.error('Failed to fetch vortaro stats:', e)
        }
    }

    useEffect(() => {
        if (isOpen) {
            fetchRepos()
            fetchVortaroStats()
        }
    }, [isOpen])

    // Focus the dialog when it opens to enable keyboard events
    useEffect(() => {
        if (isOpen && dialogRef.current) {
            dialogRef.current.focus()
        }
    }, [isOpen])

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                onClose()
            }
        }

        if (isOpen) {
            window.addEventListener('keydown', handleKeyDown)
        }

        return () => {
            window.removeEventListener('keydown', handleKeyDown)
        }
    }, [isOpen, onClose])

    const handlePull = async (repoLabel: string) => {
        setRepoStatuses(prev => ({
            ...prev,
            [repoLabel]: { ...prev[repoLabel], pullStatus: 'pulling', pullMessage: 'Pulling latest changes...' }
        }))

        try {
            const res = await adminFetch('/api/admin/pull-repo', { repo: repoLabel })

            const data = await readJson(res)

            if (res.ok && data.status === 'success') {
                setRepoStatuses(prev => ({
                    ...prev,
                    [repoLabel]: {
                        ...prev[repoLabel],
                        pullStatus: 'success',
                        pullMessage: data.changes?.hasChanges
                            ? `Updated: ${data.changes.commitCount} new commits`
                            : 'Already up to date'
                    }
                }))

                // Refresh repo data after successful pull
                await fetchRepos()
            } else {
                setRepoStatuses(prev => ({
                    ...prev,
                    [repoLabel]: {
                        ...prev[repoLabel],
                        pullStatus: 'error',
                        pullMessage: describeFailure(res, data, 'Pull failed')
                    }
                }))
            }
        } catch (error) {
            setRepoStatuses(prev => ({
                ...prev,
                [repoLabel]: {
                    ...prev[repoLabel],
                    pullStatus: 'error',
                    pullMessage: describeException(error)
                }
            }))
        }
    }

    const setBuildStatus = (repoLabel: string, buildStatus: RepoOperation, buildMessage: string, buildLog?: string) => {
        setRepoStatuses(prev => ({
            ...prev,
            [repoLabel]: { ...prev[repoLabel], buildStatus, buildMessage, buildLog }
        }))
    }

    const waitForBuild = async (repoLabel: string) => {
        const deadline = Date.now() + BUILD_POLL_LIMIT_MS
        let failures = 0
        while (mountedRef.current && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, BUILD_POLL_MS))
            let data
            try {
                const res = await adminFetch('/api/admin/operation')
                data = await readJson(res)
                if (!res.ok) throw new Error(describeFailure(res, data, 'Progress check failed'))
                failures = 0
            } catch (error) {
                failures += 1
                if (failures >= BUILD_POLL_MAX_FAILURES) {
                    setBuildStatus(repoLabel, 'error', `Lost contact with the server; the build may still be running. ${describeException(error)}`)
                    return
                }
                continue
            }
            const operation = data.operation
            if (operation?.op !== 'build' || operation.repo !== repoLabel) {
                setBuildStatus(repoLabel, 'error', 'Build status lost; check the webhook log on the server')
                return
            }
            if (operation.state === 'success') {
                setBuildStatus(repoLabel, 'success', 'Build completed and APy restarted')
                await fetchRepos()
                return
            }
            if (operation.state === 'failed') {
                setBuildStatus(repoLabel, 'error', `Build failed: ${operation.error}`, operation.logTail)
                return
            }
        }
        if (mountedRef.current) {
            setBuildStatus(repoLabel, 'error', 'Gave up waiting; the build may still be running')
        }
    }

    const handleBuild = async (repoLabel: string) => {
        setBuildStatus(repoLabel, 'building', 'Building and installing; this can take several minutes...')

        try {
            const res = await adminFetch('/api/admin/build-repo', { repo: repoLabel })
            const data = await readJson(res)
            if (res.ok && data.status === 'accepted') {
                await waitForBuild(repoLabel)
            } else {
                setBuildStatus(repoLabel, 'error', describeFailure(res, data, 'Build failed'))
            }
        } catch (error) {
            setBuildStatus(repoLabel, 'error', describeException(error))
        }
    }

    const getStatusIcon = (status: RepoOperation) => {
        switch (status) {
            case 'pulling':
            case 'building':
                return <RefreshCw className="w-4 h-4 animate-spin" />
            case 'success':
                return <CheckCircle className="w-4 h-4 text-green-400" />
            case 'error':
                return <AlertCircle className="w-4 h-4 text-red-400" />
            default:
                return null
        }
    }

    const formatDate = (dateString: string | null | undefined) => {
        if (!dateString) return 'Unknown'
        return new Date(dateString).toLocaleDateString()
    }

    const formatHash = (hash: string | null | undefined) => {
        if (!hash) return 'Unknown'
        return hash.substring(0, 7)
    }

    if (!isOpen) return null

    return (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div 
                ref={dialogRef}
                tabIndex={-1}
                className="bg-gray-800 rounded-lg max-w-4xl w-full max-h-[90vh] overflow-hidden"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-6 border-b border-gray-700">
                    <h2 className="text-xl font-semibold text-white">Dictionary Repositories</h2>
                    <button
                        onClick={onClose}
                        className="text-gray-400 hover:text-white transition-colors"
                    >
                        <X className="w-6 h-6" />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 overflow-y-auto max-h-[calc(90vh-120px)]">
                    {loading ? (
                        <div className="flex items-center justify-center py-8">
                            <RefreshCw className="w-6 h-6 animate-spin text-blue-400 mr-2" />
                            <span className="text-gray-300">Loading repositories...</span>
                        </div>
                    ) : (
                        <div className="space-y-6">
                            {/* Dictionary statistics (from vortaro) */}
                            {vortaroStats && (
                                <div className="bg-gray-700 rounded-lg p-6">
                                    <div className="flex items-center justify-between mb-3">
                                        <h3 className="text-lg font-medium text-white">
                                            Dictionary statistics
                                        </h3>
                                        <span className="text-sm text-gray-400">
                                            {vortaroStats.version && `v${vortaroStats.version}`}
                                            {vortaroStats.lastUpdated && ` · updated ${formatDate(vortaroStats.lastUpdated)}`}
                                        </span>
                                    </div>
                                    <div className="text-2xl font-semibold text-white mb-3">
                                        {vortaroStats.totalEntries.toLocaleString()}
                                        <span className="text-sm font-normal text-gray-400 ml-2">
                                            unique Ido words
                                        </span>
                                    </div>
                                    <div className="text-xs text-gray-400 mb-1">By source:</div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-1 text-sm">
                                        {Object.entries(vortaroStats.sourceStats)
                                            .sort((a, b) => b[1] - a[1])
                                            .map(([src, count]) => (
                                                <div key={src} className="flex justify-between gap-2 min-w-0">
                                                    <span className="text-gray-300 truncate" title={src}>{src}</span>
                                                    <span className="text-white font-mono">
                                                        {count.toLocaleString()}
                                                    </span>
                                                </div>
                                            ))}
                                    </div>
                                </div>
                            )}

                            {repos.map((repo) => {
                                const status = repoStatuses[repo.label] || { pullStatus: 'idle', buildStatus: 'idle' }

                                return (
                                    <div key={repo.label} className="bg-gray-700 rounded-lg p-6">
                                        {/* Repository Header */}
                                        <div className="flex items-center justify-between mb-4">
                                            <div className="flex items-center gap-3">
                                                <h3 className="text-lg font-medium text-white">
                                                    {repo.repo}
                                                </h3>
                                                <span className="text-sm text-gray-400">
                                                    ({repo.label})
                                                </span>
                                                {repo.isUpToDate && (
                                                    <CheckCircle className="w-5 h-5 text-green-400" />
                                                )}
                                            </div>
                                            <a
                                                href={repo.githubUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="flex items-center gap-1 text-blue-400 hover:text-blue-300 transition-colors"
                                            >
                                                <ExternalLink className="w-4 h-4" />
                                                GitHub
                                            </a>
                                        </div>

                                        {/* Repository Info */}
                                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4 text-sm">
                                            <div>
                                                <span className="text-gray-400">Current:</span>
                                                <div className="text-white">
                                                    {formatHash(repo.currentHash)}
                                                    {repo.buildDate && (
                                                        <div className="text-xs text-gray-400">
                                                            Built: {formatDate(repo.buildDate)}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                            <div>
                                                <span className="text-gray-400">Latest:</span>
                                                <div className="text-white">
                                                    {formatHash(repo.latestHash)}
                                                    {repo.lastCommitDate && (
                                                        <div className="text-xs text-gray-400">
                                                            {formatDate(repo.lastCommitDate)}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                            <div>
                                                <span className="text-gray-400">Status:</span>
                                                <div className={`text-sm font-medium ${repo.isUpToDate ? 'text-green-400' :
                                                    repo.needsPull ? 'text-yellow-400' : repo.needsBuild ? 'text-orange-400' : 'text-gray-400'
                                                    }`}>
                                                    {repo.isUpToDate ? 'Up to date' :
                                                        repo.needsPull ? 'Needs pull' : repo.needsBuild ? 'Needs build' : 'Unknown'}
                                                </div>
                                            </div>
                                        </div>

                                        {/* Action Buttons */}
                                        <div className="flex gap-3">
                                            <button
                                                onClick={() => handlePull(repo.label)}
                                                disabled={status.pullStatus === 'pulling' || (!!repo.latestHash && !repo.needsPull)}
                                                className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-600 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
                                            >
                                                {status.pullStatus === 'pulling' ? (
                                                    <RefreshCw className="w-4 h-4 animate-spin" />
                                                ) : (
                                                    <GitPullRequest className="w-4 h-4" />
                                                )}
                                                {status.pullStatus === 'pulling' ? 'Pulling...' : 'Pull Updates'}
                                            </button>

                                            <button
                                                onClick={() => handleBuild(repo.label)}
                                                disabled={status.buildStatus === 'building'}
                                                className="flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-700 disabled:bg-gray-600 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
                                            >
                                                {status.buildStatus === 'building' ? (
                                                    <RefreshCw className="w-4 h-4 animate-spin" />
                                                ) : (
                                                    <Hammer className="w-4 h-4" />
                                                )}
                                                {status.buildStatus === 'building' ? 'Building...' : 'Build & Install'}
                                            </button>
                                        </div>

                                        {/* Status Messages */}
                                        {(status.pullMessage || status.buildMessage) && (
                                            <div className="mt-4 space-y-2">
                                                {status.pullMessage && (
                                                    <div className="flex items-center gap-2 text-sm">
                                                        {getStatusIcon(status.pullStatus)}
                                                        <span className={
                                                            status.pullStatus === 'error' ? 'text-red-400' :
                                                                status.pullStatus === 'success' ? 'text-green-400' : 'text-gray-300'
                                                        }>
                                                            {status.pullMessage}
                                                        </span>
                                                    </div>
                                                )}
                                                {status.buildMessage && (
                                                    <div className="flex items-center gap-2 text-sm">
                                                        {getStatusIcon(status.buildStatus)}
                                                        <span className={
                                                            status.buildStatus === 'error' ? 'text-red-400' :
                                                                status.buildStatus === 'success' ? 'text-green-400' : 'text-gray-300'
                                                        }>
                                                            {status.buildMessage}
                                                        </span>
                                                    </div>
                                                )}
                                                {status.buildLog && (
                                                    <pre className="text-xs text-gray-300 bg-black/30 rounded-sm p-3 overflow-x-auto whitespace-pre-wrap">
                                                        {status.buildLog}
                                                    </pre>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="flex items-center justify-between p-6 border-t border-gray-700">
                    <button
                        onClick={fetchRepos}
                        disabled={loading}
                        className="flex items-center gap-2 px-4 py-2 text-gray-400 hover:text-white transition-colors"
                    >
                        <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                        Refresh
                    </button>
                    <button
                        onClick={onClose}
                        className="px-4 py-2 bg-gray-600 hover:bg-gray-700 text-white rounded-lg transition-colors"
                    >
                        Close
                    </button>
                </div>
            </div>
        </div>
    )
}

export default DictionariesDialog