import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Download,
  FileText,
  Menu,
  MessageSquare,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { LiveInterviewPanel } from './components/LiveInterviewPanel';
import { SetupWorkspace } from './components/SetupWorkspace';
import { StudyGuidePanel } from './components/StudyGuidePanel';
import {
  analyzeResume,
  fetchNextInterviewStep,
  generateStudyQABank,
} from './lib/api';
import type { ChatTurn, InterviewSession } from './types/interview';

type WorkspaceView = 'setup' | 'live' | 'guide';

const STORAGE_KEY = 'candidly_sessions_v1';

function createEmptySession(): InterviewSession {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    title: 'Untitled Interview',
    createdAt: now,
    updatedAt: now,
    targetRole: '',
    jobDescription: '',
    roundType: 'Mixed',
    difficulty: 'Mid-Level',
    rawResumeText: '',
    profile: null,
    turns: [],
    qaBank: [],
  };
}

function loadSessions(): InterviewSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [createEmptySession()];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as InterviewSession[];
    }
  } catch {
    // Ignore corrupted storage
  }
  return [createEmptySession()];
}

export default function App() {
  const [sessions, setSessions] = useState<InterviewSession[]>(loadSessions);
  const [activeSessionId, setActiveSessionId] = useState<string>(
    () => loadSessions()[0].id
  );
  const [activeView, setActiveView] = useState<WorkspaceView>('setup');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isInterviewLoading, setIsInterviewLoading] = useState(false);
  const [isGuideLoading, setIsGuideLoading] = useState(false);

  const [setupError, setSetupError] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [guideError, setGuideError] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
    } catch {
      // Ignore storage quota errors
    }
  }, [sessions]);

  const activeSession = useMemo(() => {
    return (
      sessions.find((s) => s.id === activeSessionId) ??
      sessions[0] ??
      createEmptySession()
    );
  }, [sessions, activeSessionId]);

  const updateActiveSession = (patch: Partial<InterviewSession>) => {
    setSessions((prev) =>
      prev.map((s) =>
        s.id === activeSession.id
          ? { ...s, ...patch, updatedAt: new Date().toISOString() }
          : s
      )
    );
  };

  const handleNewSession = () => {
    const fresh = createEmptySession();
    setSessions((prev) => [fresh, ...prev]);
    setActiveSessionId(fresh.id);
    setActiveView('setup');
    setSetupError(null);
    setLiveError(null);
    setGuideError(null);
    setMobileMenuOpen(false);
  };

  const handleDeleteSession = (id: string) => {
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (remaining.length === 0) {
        const fresh = createEmptySession();
        setActiveSessionId(fresh.id);
        return [fresh];
      }
      if (activeSessionId === id) {
        setActiveSessionId(remaining[0].id);
      }
      return remaining;
    });
  };

  const handleAnalyze = async (filePayload?: {
    base64: string;
    mimeType: string;
    fileName: string;
  }) => {
    setSetupError(null);
    setIsAnalyzing(true);
    try {
      const { profile } = await analyzeResume({
        resumeText: activeSession.rawResumeText,
        fileBase64: filePayload?.base64,
        fileMimeType: filePayload?.mimeType,
        targetRole: activeSession.targetRole,
        jobDescription: activeSession.jobDescription,
      });

      const resolvedTitle =
        activeSession.targetRole.trim() ||
        profile.candidateName ||
        'Resume Interview';

      updateActiveSession({
        profile,
        title: resolvedTitle,
        rawResumeText:
          activeSession.rawResumeText.trim() || profile.extractedText || '',
      });
    } catch (err) {
      setSetupError(
        err instanceof Error ? err.message : 'Failed to analyze resume.'
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleStartInterview = async () => {
    if (!activeSession.profile) return;
    setLiveError(null);
    setIsInterviewLoading(true);
    try {
      const res = await fetchNextInterviewStep({
        profile: activeSession.profile,
        targetRole: activeSession.targetRole,
        jobDescription: activeSession.jobDescription,
        roundType: activeSession.roundType,
        difficulty: activeSession.difficulty,
        history: [],
        actionMode: 'start',
      });

      const firstTurn: ChatTurn = {
        id: crypto.randomUUID(),
        role: 'interviewer',
        text: res.nextQuestion,
        questionCategory: res.questionCategory,
        resumeAnchor: res.resumeAnchor,
        whyAsked: res.whyAsked,
        timestamp: new Date().toISOString(),
      };

      updateActiveSession({
        turns: [firstTurn],
      });
    } catch (err) {
      setLiveError(
        err instanceof Error ? err.message : 'Failed to start interview.'
      );
    } finally {
      setIsInterviewLoading(false);
    }
  };

  const handleSubmitAnswer = async (answerText: string) => {
    if (!activeSession.profile) return;
    setLiveError(null);
    setIsInterviewLoading(true);

    const candidateTurnId = crypto.randomUUID();
    const pendingCandidateTurn: ChatTurn = {
      id: candidateTurnId,
      role: 'candidate',
      text: answerText,
      timestamp: new Date().toISOString(),
    };

    const historyPayload = activeSession.turns.map((t) => ({
      role: t.role,
      text: t.text,
      questionCategory: t.questionCategory,
    }));

    updateActiveSession({
      turns: [...activeSession.turns, pendingCandidateTurn],
    });

    try {
      const res = await fetchNextInterviewStep({
        profile: activeSession.profile,
        targetRole: activeSession.targetRole,
        jobDescription: activeSession.jobDescription,
        roundType: activeSession.roundType,
        difficulty: activeSession.difficulty,
        history: historyPayload,
        candidateAnswer: answerText,
        actionMode: 'answer',
      });

      const evaluatedTurn: ChatTurn = {
        ...pendingCandidateTurn,
        evaluation: res.hasEvaluation ? res.evaluation : undefined,
      };

      const nextQuestionTurn: ChatTurn = {
        id: crypto.randomUUID(),
        role: 'interviewer',
        text: res.nextQuestion,
        questionCategory: res.questionCategory,
        resumeAnchor: res.resumeAnchor,
        whyAsked: res.whyAsked,
        timestamp: new Date().toISOString(),
      };

      updateActiveSession({
        turns: [...activeSession.turns, evaluatedTurn, nextQuestionTurn],
      });
    } catch (err) {
      updateActiveSession({
        turns: activeSession.turns,
      });
      setLiveError(
        err instanceof Error ? err.message : 'Failed to evaluate answer.'
      );
    } finally {
      setIsInterviewLoading(false);
    }
  };

  const handleRequestHint = async () => {
    if (!activeSession.profile || activeSession.turns.length === 0) return;
    setLiveError(null);
    setIsInterviewLoading(true);
    try {
      const res = await fetchNextInterviewStep({
        profile: activeSession.profile,
        targetRole: activeSession.targetRole,
        jobDescription: activeSession.jobDescription,
        roundType: activeSession.roundType,
        difficulty: activeSession.difficulty,
        history: activeSession.turns.map((t) => ({
          role: t.role,
          text: t.text,
          questionCategory: t.questionCategory,
        })),
        actionMode: 'hint',
      });

      const lastInterviewerIdx = [...activeSession.turns]
        .reverse()
        .findIndex((t) => t.role === 'interviewer');

      if (lastInterviewerIdx !== -1 && res.hintText) {
        const realIdx = activeSession.turns.length - 1 - lastInterviewerIdx;
        const updatedTurns = activeSession.turns.map((t, idx) =>
          idx === realIdx ? { ...t, hint: res.hintText } : t
        );
        updateActiveSession({ turns: updatedTurns });
      }
    } catch (err) {
      setLiveError(
        err instanceof Error ? err.message : 'Could not fetch coaching hint.'
      );
    } finally {
      setIsInterviewLoading(false);
    }
  };

  const handleSkipQuestion = async () => {
    if (!activeSession.profile) return;
    setLiveError(null);
    setIsInterviewLoading(true);
    try {
      const res = await fetchNextInterviewStep({
        profile: activeSession.profile,
        targetRole: activeSession.targetRole,
        jobDescription: activeSession.jobDescription,
        roundType: activeSession.roundType,
        difficulty: activeSession.difficulty,
        history: activeSession.turns.map((t) => ({
          role: t.role,
          text: t.text,
          questionCategory: t.questionCategory,
        })),
        actionMode: 'skip',
      });

      const nextQuestionTurn: ChatTurn = {
        id: crypto.randomUUID(),
        role: 'interviewer',
        text: res.nextQuestion,
        questionCategory: res.questionCategory,
        resumeAnchor: res.resumeAnchor,
        whyAsked: res.whyAsked,
        timestamp: new Date().toISOString(),
      };

      updateActiveSession({
        turns: [...activeSession.turns, nextQuestionTurn],
      });
    } catch (err) {
      setLiveError(
        err instanceof Error ? err.message : 'Could not load next question.'
      );
    } finally {
      setIsInterviewLoading(false);
    }
  };

  const handleGenerateGuide = async (count = 6) => {
    if (!activeSession.profile) return;
    setGuideError(null);
    setIsGuideLoading(true);
    try {
      const { items } = await generateStudyQABank({
        profile: activeSession.profile,
        targetRole: activeSession.targetRole,
        jobDescription: activeSession.jobDescription,
        roundType: activeSession.roundType,
        difficulty: activeSession.difficulty,
        count,
      });

      const withIds = items.map((item) => ({
        ...item,
        id: crypto.randomUUID(),
      }));

      updateActiveSession({ qaBank: withIds });
    } catch (err) {
      setGuideError(
        err instanceof Error ? err.message : 'Failed to generate study guide.'
      );
    } finally {
      setIsGuideLoading(false);
    }
  };

  const handleExportTranscript = () => {
    if (activeSession.turns.length === 0) return;
    const lines: string[] = [
      `# Resume Interview Transcript — ${activeSession.title}`,
      `Candidate: ${activeSession.profile?.candidateName ?? 'Candidate'}`,
      `Focus: ${activeSession.roundType} · Difficulty: ${activeSession.difficulty}`,
      '',
      '---',
      '',
    ];

    activeSession.turns.forEach((t) => {
      if (t.role === 'interviewer') {
        lines.push(`### Interviewer (${t.questionCategory ?? 'Question'})`);
        if (t.resumeAnchor) lines.push(`*Anchor: ${t.resumeAnchor}*`);
        lines.push('');
        lines.push(t.text);
        lines.push('');
      } else {
        lines.push('### Candidate Answer');
        lines.push(t.text);
        lines.push('');
        if (t.evaluation) {
          lines.push(
            `**Feedback:** ${t.evaluation.clarityRating} (${t.evaluation.scoreOutOfTen}/10)`
          );
          lines.push(
            `- Strengths: ${t.evaluation.strengths.join('; ')}`
          );
          lines.push(
            `- Improvements: ${t.evaluation.improvements.join('; ')}`
          );
          lines.push(`- Sample Answer: ${t.evaluation.sampleStrongAnswer}`);
          lines.push('');
        }
      }
    });

    const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'interview-transcript.md';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const viewLabel =
    activeView === 'setup'
      ? 'Resume Setup'
      : activeView === 'live'
        ? 'Live Q&A'
        : 'Study Guide';

  const navItems: Array<{
    id: WorkspaceView;
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'setup',
      label: 'Resume Setup',
      icon: <FileText className="h-4 w-4 shrink-0" />,
    },
    {
      id: 'live',
      label: 'Live Q&A',
      icon: <MessageSquare className="h-4 w-4 shrink-0" />,
    },
    {
      id: 'guide',
      label: 'Study Guide',
      icon: <BookOpen className="h-4 w-4 shrink-0" />,
    },
  ];

  const sidebarContent = (
    <div className="flex h-full flex-col bg-white">
      <div className="flex h-14 items-center justify-between border-b border-slate-200 px-5">
        <span className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
          Candidly
        </span>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="Close sidebar"
          className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="p-4">
        <button
          type="button"
          onClick={handleNewSession}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-900 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          <Plus className="h-3.5 w-3.5" />
          New Interview Session
        </button>
      </div>

      <nav className="space-y-1 px-3" aria-label="Workspace views">
        {navItems.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveView(item.id);
                setMobileMenuOpen(false);
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                isActive
                  ? 'bg-slate-100 text-slate-900'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="mt-6 flex-1 overflow-y-auto border-t border-slate-200 px-3 py-4">
        <p className="px-2 text-xs font-medium text-slate-500">
          Saved Sessions
        </p>
        <ul className="mt-2 space-y-1">
          {sessions.map((s) => {
            const isCurrent = s.id === activeSession.id;
            const qCount = s.turns.filter((t) => t.role === 'interviewer').length;
            return (
              <li
                key={s.id}
                className={`group flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors ${
                  isCurrent
                    ? 'bg-blue-50/70 text-blue-900'
                    : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveSessionId(s.id);
                    setSetupError(null);
                    setLiveError(null);
                    setGuideError(null);
                    setMobileMenuOpen(false);
                  }}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="truncate font-medium">
                    {s.title || 'Untitled Interview'}
                  </div>
                  <div className="mt-0.5 truncate text-slate-500 tabular-nums">
                    {s.roundType} · {qCount} Qs
                  </div>
                </button>
                {sessions.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleDeleteSession(s.id)}
                    aria-label={`Delete session ${s.title}`}
                    className="rounded p-1 text-slate-400 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-slate-200 hover:text-slate-700 focus:opacity-100"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#F8FAFC] text-[#0F172A]">
      <aside className="hidden w-[260px] shrink-0 border-r border-slate-200 lg:block">
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-900/30"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-50 h-full w-[260px] border-r border-slate-200 bg-white">
            {sidebarContent}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-8 border-b border-slate-200 bg-white px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>

            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="font-medium text-slate-500 whitespace-nowrap shrink-0">
                Candidly
              </span>
              <span className="text-slate-300" aria-hidden="true">
                /
              </span>
              <span className="max-w-[200px] truncate font-medium text-slate-700 sm:max-w-xs">
                {activeSession.title || 'Untitled Interview'}
              </span>
              <span className="text-slate-300" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-slate-900 whitespace-nowrap shrink-0">
                {viewLabel}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {activeView === 'live' && activeSession.turns.length > 0 ? (
              <button
                type="button"
                onClick={handleExportTranscript}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                Export Transcript
              </button>
            ) : activeSession.profile && activeView === 'setup' ? (
              <button
                type="button"
                onClick={() => setActiveView('live')}
                className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                Open Live Q&amp;A
              </button>
            ) : null}
          </div>
        </header>

        <main className="flex-1">
          {activeView === 'setup' && (
            <SetupWorkspace
              session={activeSession}
              isAnalyzing={isAnalyzing}
              error={setupError}
              onUpdateSession={updateActiveSession}
              onAnalyze={handleAnalyze}
              onGoToLive={() => setActiveView('live')}
              onGoToGuide={() => setActiveView('guide')}
            />
          )}

          {activeView === 'live' && (
            <LiveInterviewPanel
              session={activeSession}
              isLoading={isInterviewLoading}
              error={liveError}
              onStartInterview={handleStartInterview}
              onSubmitAnswer={handleSubmitAnswer}
              onRequestHint={handleRequestHint}
              onSkipQuestion={handleSkipQuestion}
              onResetTranscript={() => {
                setLiveError(null);
                updateActiveSession({ turns: [] });
              }}
              onGoToSetup={() => setActiveView('setup')}
            />
          )}

          {activeView === 'guide' && (
            <StudyGuidePanel
              session={activeSession}
              isLoading={isGuideLoading}
              error={guideError}
              onGenerateGuide={handleGenerateGuide}
              onGoToSetup={() => setActiveView('setup')}
            />
          )}
        </main>
      </div>
    </div>
  );
}
