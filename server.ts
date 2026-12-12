import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = 'gemini-4-hydrogen';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add your Gemini API key in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return { status: 500, message: raw };
  }
  if (raw.includes('API_KEY_INVALID') || raw.includes('400')) {
    return {
      status: 400,
      message:
        'Invalid Gemini request or API key. Check your GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      status: 403,
      message:
        'Permission denied by Gemini API. Verify your API key in Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit or quota reached. Please wait a moment and try again.',
    };
  }
  return { status: 500, message: raw || 'Unexpected server error.' };
}

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('503') || msg.includes('500') || msg.includes('ECONNRESET');
      if (!isTransient || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

const app = express();
app.use(express.json({ limit: '15mb' }));

app.post('/api/interview/analyze-resume', async (req, res) => {
  try {
    const {
      resumeText,
      fileBase64,
      fileMimeType,
      targetRole,
      jobDescription,
    } = req.body as {
      resumeText?: string;
      fileBase64?: string;
      fileMimeType?: string;
      targetRole?: string;
      jobDescription?: string;
    };

    if ((!resumeText || !resumeText.trim()) && !fileBase64) {
      return res.status(400).json({
        error: 'Please paste your resume text or upload a PDF/TXT resume file.',
      });
    }

    const ai = getGeminiClient();

    const promptParts: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    > = [];

    if (fileBase64 && fileMimeType) {
      promptParts.push({
        inlineData: {
          mimeType: fileMimeType,
          data: fileBase64,
        },
      });
    }

    const contextPrompt = [
      'Analyze the provided candidate resume carefully.',
      targetRole ? `Target Role: ${targetRole}` : '',
      jobDescription ? `Target Job Description:\n${jobDescription}` : '',
      resumeText && resumeText.trim()
        ? `Resume Text:\n${resumeText.trim()}`
        : 'Extract the full resume details from the attached document.',
      'Return structured facts grounded strictly in the resume. Do not invent achievements or skills that are not present. For probeAreas, identify 4 to 6 specific claims, metrics, transitions, or technical architectures from the resume that an interviewer will test deeply.',
    ]
      .filter(Boolean)
      .join('\n\n');

    promptParts.push({ text: contextPrompt });

    const response = await withRetry(() =>
      ai.models.generateContent({
        model: MODEL_NAME,
        contents: { parts: promptParts },
        config: {
          systemInstruction:
            'You are an executive technical recruiter and structured resume analyst. Extract accurate, grounded details from the resume and identify high-signal interview probe areas.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              candidateName: { type: Type.STRING },
              headline: { type: Type.STRING },
              yearsExperience: { type: Type.STRING },
              coreSkills: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              experienceHighlights: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    role: { type: Type.STRING },
                    company: { type: Type.STRING },
                    duration: { type: Type.STRING },
                    keyClaims: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                },
              },
              notableProjects: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    summary: { type: Type.STRING },
                    techStack: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                },
              },
              probeAreas: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    topic: { type: Type.STRING },
                    reason: { type: Type.STRING },
                    resumeQuote: { type: Type.STRING },
                  },
                },
              },
              extractedText: {
                type: Type.STRING,
                description:
                  'Clean plain-text transcription/summary of the resume content for downstream Q&A context.',
              },
            },
            required: [
              'candidateName',
              'headline',
              'yearsExperience',
              'coreSkills',
              'experienceHighlights',
              'notableProjects',
              'probeAreas',
              'extractedText',
            ],
          },
        },
      })
    );

    const parsed = JSON.parse((response.text ?? '{}').trim());
    return res.json({ profile: parsed });
  } catch (err) {
    const { status, message } = formatGeminiError(err);
    return res.status(status).json({ error: message });
  }
});

app.post('/api/interview/next-question', async (req, res) => {
  try {
    const {
      profile,
      targetRole,
      jobDescription,
      roundType,
      difficulty,
      history,
      candidateAnswer,
      actionMode,
    } = req.body as {
      profile?: Record<string, unknown>;
      targetRole?: string;
      jobDescription?: string;
      roundType?: string;
      difficulty?: string;
      history?: Array<{ role: string; text: string; questionCategory?: string }>;
      candidateAnswer?: string;
      actionMode?: 'start' | 'answer' | 'hint' | 'skip';
    };

    if (!profile) {
      return res.status(400).json({ error: 'Resume profile is required.' });
    }

    const ai = getGeminiClient();

    const transcriptText = (history ?? [])
      .map((turn, idx) => `${idx + 1}. [${turn.role.toUpperCase()}]: ${turn.text}`)
      .join('\n\n');

    const isEvaluatingAnswer =
      actionMode === 'answer' && Boolean(candidateAnswer?.trim());
    const isHintRequest = actionMode === 'hint';

    const userPrompt = [
      `Candidate Resume Profile:\n${JSON.stringify(profile, null, 2)}`,
      targetRole ? `Target Role: ${targetRole}` : '',
      jobDescription ? `Target Job Description:\n${jobDescription}` : '',
      `Interview Round Type: ${roundType || 'Mixed'}`,
      `Difficulty Level: ${difficulty || 'Mid-Level'}`,
      transcriptText
        ? `Conversation Transcript So Far:\n${transcriptText}`
        : 'No questions asked yet.',
      isEvaluatingAnswer
        ? `Latest Candidate Answer:\n${candidateAnswer?.trim()}\n\nEvaluate this answer thoroughly against their resume claims and the target role, then ask the next natural interview question (either a sharp follow-up if the answer left gaps, or a new question targeting an uncovered probe area from their resume).`
        : isHintRequest
          ? 'The candidate asked for coaching/a hint on the current question without advancing yet. Provide a concise, high-value hint referencing their own resume experience and keep the current question active.'
          : actionMode === 'skip'
            ? 'The candidate wants to move to a different question from their resume. Ask a fresh, specific question tied to another part of their resume.'
            : 'Start the interview by asking the first tailored, high-signal interview question directly anchored to a specific project, metric, or role on their resume.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const response = await withRetry(() =>
      ai.models.generateContent({
        model: MODEL_NAME,
        contents: userPrompt,
        config: {
          systemInstruction:
            'You are a seasoned, fair, incisive interviewer conducting a realistic resume-based interview. Every question must reference concrete details from the candidate resume (company, project, metric, or technology). When evaluating answers, give honest, constructive, specific feedback—never generic praise. Provide a concrete improved sample answer using the candidate’s real background.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              hasEvaluation: { type: Type.BOOLEAN },
              evaluation: {
                type: Type.OBJECT,
                properties: {
                  clarityRating: {
                    type: Type.STRING,
                    description: 'Must be one of: Strong, Solid, Needs Refinement',
                  },
                  scoreOutOfTen: { type: Type.INTEGER },
                  strengths: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  improvements: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  sampleStrongAnswer: { type: Type.STRING },
                  resumeAlignmentNote: { type: Type.STRING },
                },
                required: [
                  'clarityRating',
                  'scoreOutOfTen',
                  'strengths',
                  'improvements',
                  'sampleStrongAnswer',
                  'resumeAlignmentNote',
                ],
              },
              hintText: { type: Type.STRING },
              nextQuestion: { type: Type.STRING },
              questionCategory: { type: Type.STRING },
              resumeAnchor: { type: Type.STRING },
              whyAsked: { type: Type.STRING },
            },
            required: [
              'hasEvaluation',
              'nextQuestion',
              'questionCategory',
              'resumeAnchor',
              'whyAsked',
            ],
          },
        },
      })
    );

    const parsed = JSON.parse((response.text ?? '{}').trim());
    return res.json(parsed);
  } catch (err) {
    const { status, message } = formatGeminiError(err);
    return res.status(status).json({ error: message });
  }
});

app.post('/api/interview/generate-qa-bank', async (req, res) => {
  try {
    const { profile, targetRole, jobDescription, roundType, difficulty, count } =
      req.body as {
        profile?: Record<string, unknown>;
        targetRole?: string;
        jobDescription?: string;
        roundType?: string;
        difficulty?: string;
        count?: number;
      };

    if (!profile) {
      return res.status(400).json({ error: 'Resume profile is required.' });
    }

    const ai = getGeminiClient();
    const questionCount = Math.min(Math.max(Number(count) || 6, 3), 10);

    const prompt = [
      `Candidate Resume Profile:\n${JSON.stringify(profile, null, 2)}`,
      targetRole ? `Target Role: ${targetRole}` : '',
      jobDescription ? `Target Job Description:\n${jobDescription}` : '',
      `Round Focus: ${roundType || 'Mixed'}`,
      `Difficulty: ${difficulty || 'Mid-Level'}`,
      `Generate ${questionCount} realistic, resume-grounded interview questions and complete model answers. Each item must quote or reference a specific claim, project, or experience from the candidate resume, explain why interviewers ask it, list 3-4 crisp talking points, and provide a first-person sample strong answer tailored to the candidate's actual background.`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const response = await withRetry(() =>
      ai.models.generateContent({
        model: MODEL_NAME,
        contents: prompt,
        config: {
          systemInstruction:
            'You are an executive interview coach building a personalized Q&A preparation guide grounded strictly in the candidate resume.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                question: { type: Type.STRING },
                category: { type: Type.STRING },
                difficulty: { type: Type.STRING },
                resumeAnchor: { type: Type.STRING },
                whyInterviewerAsks: { type: Type.STRING },
                talkingPoints: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                sampleAnswer: { type: Type.STRING },
              },
              required: [
                'question',
                'category',
                'difficulty',
                'resumeAnchor',
                'whyInterviewerAsks',
                'talkingPoints',
                'sampleAnswer',
              ],
            },
          },
        },
      })
    );

    const items = JSON.parse((response.text ?? '[]').trim());
    return res.json({ items });
  } catch (err) {
    const { status, message } = formatGeminiError(err);
    return res.status(status).json({ error: message });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
