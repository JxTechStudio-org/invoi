import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import {
    createAnalysisJob,
    getAnalysisJob,
    getLatestAnalysis,
    isAnalysisType
} from '../api/analyticsApi'
import type {
    AnalysisJob,
    AnalysisRequestBody,
    AnalysisResult,
    AnalysisType
} from '../api/analyticsApi'

const ACTIVE_JOB_KEY = 'invoi_active_analytics_job_id'
const SELECTED_TYPE_KEY = 'invoi_analytics_selected_type'

const POLL_INTERVAL_MS = 3_000
/** Stop polling a job still pending this long after its createdAt (contract §7). */
export const MAX_PENDING_MS = 4 * 60 * 1000

const BUDGET_REACHED_CODE = 'ANALYTICS_BUDGET_REACHED'
const TIMED_OUT_MESSAGE = 'التحليل أخذ وقتاً أطول من المتوقع، حاول مرة ثانية بعد قليل'
const FAILED_MESSAGE = 'تعذر إكمال التحليل، حاول مرة ثانية'

interface ApiErrorBody {
    message?: unknown
    code?: unknown
    limit?: unknown
    jobId?: unknown
}

function errorBody(error: unknown): ApiErrorBody | undefined {
    if (!isAxiosError(error)) return undefined
    const data: unknown = error.response?.data
    return data && typeof data === 'object' ? (data as ApiErrorBody) : undefined
}

function isNotFound(error: unknown): boolean {
    return isAxiosError(error) && error.response?.status === 404
}

/** The pending job id the backend returns with a 409, if any. */
function runningJobId(error: unknown): string | null {
    if (!isAxiosError(error) || error.response?.status !== 409) return null
    const jobId = errorBody(error)?.jobId
    return typeof jobId === 'string' && jobId ? jobId : null
}

function getErrorMessage(error: unknown): string {
    if (isAxiosError(error)) {
        const status = error.response?.status
        const body = errorBody(error)
        if (typeof body?.message === 'string' && body.message.trim()) {
            return body.message
        }
        if (status === 429) {
            return typeof body?.limit === 'number'
                ? `لقد وصلت إلى الحد اليومي المسموح به للتحليلات (${body.limit} تحليلات يومياً)`
                : 'لقد وصلت إلى الحد اليومي المسموح به للتحليلات'
        }
        if (status === 403 && body?.code === BUDGET_REACHED_CODE) {
            return 'تم الوصول إلى حد ميزانية الذكاء الاصطناعي لهذا الشهر، حاول مرة أخرى الشهر القادم'
        }
        if (status === 504 || error.code === 'ECONNABORTED') return TIMED_OUT_MESSAGE
        if (status === 502) return 'تعذر إكمال التحليل حالياً، حاول مرة ثانية'
        if (status === 500) return 'حدث خطأ في خادم التحليل، حاول مرة ثانية'
        if (status === 404) return 'خدمة التحليل غير متوفرة أو المسار غير موجود'
        if (status === 400) return 'طلب التحليل غير صالح'
        if (!error.response) return 'تعذر الاتصال بالخادم، تحقق من الاتصال وحاول مرة ثانية'
    }
    if (typeof error === 'string') return error
    if (error instanceof Error) return error.message
    return 'حدث خطأ غير متوقع، حاول مرة ثانية'
}

/** Retrying the same request can't succeed today: daily limit, monthly budget, bad request. */
function isRetryable(error: unknown): boolean {
    if (!isAxiosError(error)) return true
    const status = error.response?.status
    return status !== 400 && status !== 403 && status !== 429
}

function requestFromJob(job: Pick<AnalysisJob, 'type' | 'question'>): AnalysisRequestBody {
    return job.type === 'custom_question' && job.question
        ? { type: job.type, question: job.question }
        : { type: job.type }
}

export function useAnalytics() {
    const queryClient = useQueryClient()

    const [activeJobId, setActiveJobId] = useState<string | null>(() => {
        return localStorage.getItem(ACTIVE_JOB_KEY)
    })
    // When this page started polling the active job; the deadline when createdAt is not known yet
    const [pollingSince, setPollingSince] = useState(() => Date.now())
    // Job id whose polling stopped after MAX_PENDING_MS
    const [timedOutJobId, setTimedOutJobId] = useState<string | null>(null)

    // A stored type that was removed since (e.g. top_suppliers) counts as no selection
    const [selectedType, setSelectedType] = useState<AnalysisType | null>(() => {
        const stored = localStorage.getItem(SELECTED_TYPE_KEY)
        if (isAnalysisType(stored)) return stored
        if (stored) localStorage.removeItem(SELECTED_TYPE_KEY)
        return null
    })

    // Fast path for retry; after a refresh the request is rebuilt from the failed job
    const [lastRequest, setLastRequest] = useState<AnalysisRequestBody | null>(null)

    const selectType = (type: AnalysisType) => {
        setSelectedType(type)
        localStorage.setItem(SELECTED_TYPE_KEY, type)
    }

    const startPolling = (jobId: string) => {
        setActiveJobId(jobId)
        setPollingSince(Date.now())
        setTimedOutJobId(null)
        localStorage.setItem(ACTIVE_JOB_KEY, jobId)
    }

    const stopPolling = () => {
        setActiveJobId(null)
        localStorage.removeItem(ACTIVE_JOB_KEY)
    }

    // Fetch latest completed results per type on load
    const latestQuery = useQuery({
        queryKey: ['analytics', 'latest'],
        queryFn: getLatestAnalysis,
        staleTime: 30_000,
    })

    const timedOut = Boolean(activeJobId) && timedOutJobId === activeJobId

    // Poll the active job while pending. Network and server errors keep polling (the stored id
    // is kept); a 404 drops the id; MAX_PENDING_MS after createdAt polling stops.
    const jobQuery = useQuery({
        queryKey: ['analytics', 'job', activeJobId],
        queryFn: () => getAnalysisJob(activeJobId!),
        enabled: Boolean(activeJobId) && !timedOut,
        retry: (failureCount, error) => !isNotFound(error) && failureCount < 2,
        refetchInterval: (query) => {
            if (isNotFound(query.state.error)) return false
            const data = query.state.data
            return !data || data.status === 'pending' ? POLL_INTERVAL_MS : false
        },
    })
    // A job of a type that no longer exists (e.g. top_suppliers) is ignored and forgotten below
    const staleTypeJob = jobQuery.data?.id === activeJobId && !isAnalysisType(jobQuery.data?.type)
    const job = jobQuery.data?.id === activeJobId && !staleTypeJob ? jobQuery.data : undefined

    const createMutation = useMutation({
        mutationFn: createAnalysisJob,
        onSuccess: (data) => startPolling(data.jobId),
        onError: (error) => {
            // A job is already running (e.g. started in another tab): follow it instead
            const jobId = runningJobId(error)
            if (jobId) startPolling(jobId)
        },
    })

    // Handle job status transitions
    useEffect(() => {
        if (!job) return
        if (job.status === 'completed') {
            localStorage.removeItem(ACTIVE_JOB_KEY)
            queryClient.invalidateQueries({ queryKey: ['analytics', 'latest'] })
        } else if (job.status === 'failed') {
            localStorage.removeItem(ACTIVE_JOB_KEY)
        } else if (job.type !== selectedType) {
            // Resumed job (after a refresh or a 409): show its type
            setSelectedType(job.type)
            localStorage.setItem(SELECTED_TYPE_KEY, job.type)
        }
    }, [job, queryClient, selectedType])

    // A job that no longer exists (deleted, or stored by another account in this browser),
    // or whose type was removed
    useEffect(() => {
        if (activeJobId && (isNotFound(jobQuery.error) || staleTypeJob)) {
            setActiveJobId(null)
            localStorage.removeItem(ACTIVE_JOB_KEY)
        }
    }, [activeJobId, jobQuery.error, staleTypeJob])

    // Safety net: stop polling a job still pending MAX_PENDING_MS after it was created
    const jobPending = Boolean(activeJobId) && (!job || job.status === 'pending')
    const createdAtMs = job ? new Date(job.createdAt).getTime() : NaN
    const deadline = (Number.isNaN(createdAtMs) ? pollingSince : createdAtMs) + MAX_PENDING_MS
    useEffect(() => {
        if (!activeJobId || !jobPending || timedOut) return
        const jobId = activeJobId
        const timer = setTimeout(() => {
            setTimedOutJobId(jobId)
            localStorage.removeItem(ACTIVE_JOB_KEY)
        }, Math.max(0, deadline - Date.now()))
        return () => clearTimeout(timer)
    }, [activeJobId, jobPending, timedOut, deadline])

    // If no type was selected yet, select the most recent one from latestQuery
    useEffect(() => {
        if (!selectedType && latestQuery.data) {
            const entries = Object.entries(latestQuery.data)
            if (entries.length > 0) {
                entries.sort((a, b) => {
                    const dateA = new Date(a[1].generatedAt).getTime() || 0
                    const dateB = new Date(b[1].generatedAt).getTime() || 0
                    return dateB - dateA
                })
                const newestType = entries[0][0] as AnalysisType
                setSelectedType(newestType)
            }
        }
    }, [selectedType, latestQuery.data])

    const isJobPending = jobPending && !timedOut
    const isPending = createMutation.isPending || isJobPending

    const run = (body: AnalysisRequestBody, options?: { force?: boolean }) => {
        // Prevent duplicate submissions while an analysis is pending
        if (isPending) return

        // If clicking a preset type that has already been generated and not forcing re-run:
        // Switch to viewing the latest result immediately without consuming daily quota
        if (
            !options?.force &&
            body.type !== 'custom_question' &&
            latestQuery.data?.[body.type] &&
            selectedType !== body.type
        ) {
            createMutation.reset()
            selectType(body.type)
            stopPolling()
            return
        }

        setLastRequest(body)
        selectType(body.type)
        createMutation.mutate(body)
    }

    // The request to repeat: the one sent from this page, else the failed or timed-out job's
    const retryRequest: AnalysisRequestBody | null =
        lastRequest ?? (job && (job.status === 'failed' || timedOut) ? requestFromJob(job) : null)

    const retry = () => {
        if (!retryRequest || isPending) return
        createMutation.reset()
        stopPolling()
        run(retryRequest, { force: true })
    }

    // Determine current result:
    // 1. If currently polling job just completed and matches selectedType, show its result
    // 2. Otherwise show latest result for the selected type
    let result: AnalysisResult | null = null
    if (
        job?.status === 'completed' &&
        job.result &&
        (!selectedType || job.type === selectedType)
    ) {
        result = job.result
    } else if (selectedType && latestQuery.data?.[selectedType]) {
        result = latestQuery.data[selectedType]
    }

    // Determine active type to highlight button
    const activeType: AnalysisType | undefined = isPending
        ? job?.type || lastRequest?.type || selectedType || undefined
        : result?.type || selectedType || undefined

    // Determine error message. A 409 is not an error: polling resumes on the running job.
    let errorMessage: string | null = null
    let canRetry = true
    if (createMutation.isError && !runningJobId(createMutation.error)) {
        errorMessage = getErrorMessage(createMutation.error)
        canRetry = isRetryable(createMutation.error)
    } else if (job?.status === 'failed') {
        errorMessage = job.error || FAILED_MESSAGE
    } else if (timedOut) {
        errorMessage = TIMED_OUT_MESSAGE
    }
    canRetry = canRetry && Boolean(retryRequest)

    // Polling hit a network or server error and keeps trying
    const connectionProblem = isJobPending && jobQuery.isError && !isNotFound(jobQuery.error)

    return {
        run,
        retry,
        canRetry,
        result,
        isPending,
        activeType,
        errorMessage,
        connectionProblem,
    }
}
