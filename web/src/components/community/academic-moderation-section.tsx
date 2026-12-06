import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Loader2, Plus, ShieldCheck, Trash2 } from "lucide-react";
import {
  communitiesApi,
  type AcademicModerationSettings
} from "../../api/communities.api";
import type { Community } from "../../types/community";
import { useAuthStore } from "../../store/auth.store";
import { useToastStore } from "../../store/toast.store";

const DEFAULT_POLICY =
  "This Study Circle is dedicated to learning, academic discussions, doubt-solving, sharing educational resources, and collaborating on study-related topics. Messages unrelated to the community's academic purpose may be restricted to help maintain a focused learning environment.";
const MAX_SUBJECT_LENGTH = 120;
const MAX_TOPICS = 20;
const MAX_TOPIC_LENGTH = 60;

interface AcademicModerationSectionProps {
  community: Community;
}

function hasActiveCommunityAdminRole(community: Community) {
  return (
    community.membershipStatus === "ACTIVE" &&
    (community.membershipRole === "OWNER" || community.membershipRole === "MODERATOR")
  );
}

function canManageAcademicSettings(community: Community, user: ReturnType<typeof useAuthStore.getState>["user"]) {
  if (user?.role === "ADMIN") return true;
  if (!user?._id) return false;
  if (community.ownerId === user._id || community.owner?._id === user._id) return true;
  return hasActiveCommunityAdminRole(community);
}

export function AcademicModerationSection({ community }: AcademicModerationSectionProps) {
  const user = useAuthStore((state) => state.user);
  const { addToast } = useToastStore();
  const queryClient = useQueryClient();
  const canManage = canManageAcademicSettings(community, user);
  const canReadPolicy = Boolean(
    user?.role === "ADMIN" ||
      community.ownerId === user?._id ||
      community.owner?._id === user?._id ||
      community.isMember
  );
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [subject, setSubject] = useState("");
  const [topics, setTopics] = useState<string[]>([]);
  const [newTopic, setNewTopic] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const getSaveErrorMessage = (error: unknown) => {
    if (!error || typeof error !== "object") return "Could not save academic discussion settings. Your changes are still here.";
    const maybeError = error as {
      message?: unknown;
      response?: { data?: { message?: unknown } };
    };
    if (typeof maybeError.response?.data?.message === "string") return maybeError.response.data.message;
    if (typeof maybeError.message === "string") return maybeError.message;
    return "Could not save academic discussion settings. Your changes are still here.";
  };

  const policyQuery = useQuery({
    queryKey: ["community-academic-policy", community._id],
    queryFn: () => communitiesApi.academicPolicy(community._id),
    enabled: canReadPolicy,
    retry: false
  });
  const settingsQuery = useQuery({
    queryKey: ["community-academic-moderation-settings", community._id],
    queryFn: () => communitiesApi.academicModerationSettings(community._id),
    enabled: canManage,
    retry: false
  });

  useEffect(() => {
    if (!settingsQuery.data || dirty) return;
    setEnabled(settingsQuery.data.enabled);
    setSubject(settingsQuery.data.subject);
    setTopics(settingsQuery.data.permittedTopics);
  }, [settingsQuery.data, dirty]);

  const saveMutation = useMutation({
    mutationFn: (settings: Partial<AcademicModerationSettings>) =>
      communitiesApi.updateAcademicModerationSettings(community._id, settings),
    onSuccess: async (saved) => {
      setEnabled(saved.enabled);
      setSubject(saved.subject);
      setTopics(saved.permittedTopics);
      setDirty(false);
      setFormError(null);
      await Promise.all([
        queryClient.setQueryData(["community-academic-moderation-settings", community._id], saved),
        queryClient.invalidateQueries({ queryKey: ["community-academic-policy", community._id] })
      ]);
      addToast("Academic discussion settings saved", "success");
    },
    onError: (error: unknown) => {
      setFormError(getSaveErrorMessage(error));
    }
  });

  const markDirty = () => {
    setDirty(true);
    setFormError(null);
  };

  const addTopic = () => {
    const value = newTopic.trim().replace(/\s+/g, " ");
    if (!value) return;
    if (value.length > MAX_TOPIC_LENGTH) {
      setFormError(`Each topic must be ${MAX_TOPIC_LENGTH} characters or fewer.`);
      return;
    }
    if (topics.some((topic) => topic.toLocaleLowerCase() === value.toLocaleLowerCase())) {
      setFormError("That topic is already listed.");
      return;
    }
    if (topics.length >= MAX_TOPICS) {
      setFormError(`You can add up to ${MAX_TOPICS} topics.`);
      return;
    }
    markDirty();
    setTopics((current) => [...current, value]);
    setNewTopic("");
  };

  const handleSave = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanSubject = subject.trim().replace(/\s+/g, " ");
    const cleanTopics = topics.map((topic) => topic.trim().replace(/\s+/g, " "));
    if ((enabled && cleanSubject.length === 0) || cleanSubject.length > MAX_SUBJECT_LENGTH) {
      setFormError(`Enter a subject from 1 to ${MAX_SUBJECT_LENGTH} characters.`);
      return;
    }
    if (cleanTopics.length > MAX_TOPICS || cleanTopics.some((topic) => !topic || topic.length > MAX_TOPIC_LENGTH)) {
      setFormError(`Topics must be 1–${MAX_TOPIC_LENGTH} characters, with at most ${MAX_TOPICS} topics.`);
      return;
    }
    const normalized = cleanTopics.map((topic) => topic.toLocaleLowerCase());
    if (new Set(normalized).size !== normalized.length) {
      setFormError("Remove duplicate topics before saving.");
      return;
    }
    saveMutation.mutate({
      enabled,
      ...(cleanSubject ? { subject: cleanSubject } : {}),
      permittedTopics: cleanTopics
    });
  };

  const policy = policyQuery.data;

  return (
    <section
      aria-labelledby={`academic-policy-title-${community._id}`}
      className="mt-5 rounded-2xl border border-[#1E90FF]/20 bg-sky-50/70 p-4 dark:bg-[#0E1B31]"
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#1E90FF]/10 text-[#1E90FF] dark:bg-[#1E90FF]/15">
          <BookOpen size={17} aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h4 id={`academic-policy-title-${community._id}`} className="text-sm font-bold text-slate-900 dark:text-white">
            {policy?.title || "Academic-Only Discussion"}
          </h4>
          <p className="mt-1 break-words text-xs leading-relaxed text-slate-600 dark:text-slate-300 sm:text-sm">
            {policy?.description || DEFAULT_POLICY}
          </p>
          {policy && (
            <p className="mt-2 text-[11px] font-medium text-slate-500 dark:text-slate-400" role="status">
              Academic-only settings are {policy.enabled ? "enabled" : "disabled"} for this Study Circle.
            </p>
          )}
          {policyQuery.isLoading && canReadPolicy && (
            <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400" role="status">
              Loading current Study Circle policy…
            </p>
          )}
          {policyQuery.isError && canReadPolicy && (
            <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300" role="status">
              Current settings could not be loaded. The description above is the standard Study Circle policy.
            </p>
          )}
          {!canReadPolicy && (
            <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
              Join this Study Circle to view its current academic scope.
            </p>
          )}

          {policy?.subject && (
            <p className="mt-2 break-words text-xs text-slate-600 dark:text-slate-300">
              <span className="font-semibold">Subject:</span> {policy.subject}
            </p>
          )}
          {policy?.permittedTopics?.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Permitted academic topics">
              {policy.permittedTopics.map((topic) => (
                <span key={topic} className="max-w-full break-words rounded-lg bg-white/80 px-2 py-1 text-[11px] text-slate-600 dark:bg-white/5 dark:text-slate-300">
                  {topic}
                </span>
              ))}
            </div>
          ) : null}

          {canManage && (
            <div className="mt-3 border-t border-sky-200/70 pt-3 dark:border-white/10">
              {!editing ? (
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className="inline-flex min-h-9 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:border-[#1E90FF]/40 hover:text-[#1E90FF] dark:border-white/10 dark:bg-[#0B132B] dark:text-slate-200"
                >
                  <ShieldCheck size={14} aria-hidden="true" />
                  Manage academic settings
                </button>
              ) : settingsQuery.isLoading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-slate-500" role="status">
                  <Loader2 size={14} className="animate-spin" /> Loading settings…
                </div>
              ) : settingsQuery.isError ? (
                <div className="space-y-2" role="alert">
                  <p className="text-xs text-rose-700 dark:text-rose-300">
                    Could not load settings. Your permissions may have changed; try refreshing this page.
                  </p>
                  <button type="button" onClick={() => settingsQuery.refetch()} className="text-xs font-semibold text-[#1E90FF] underline">Try again</button>
                  <button type="button" onClick={() => setEditing(false)} className="ml-3 text-xs text-slate-500 underline">Close</button>
                </div>
              ) : (
                <form className="space-y-3" onSubmit={handleSave}>
                  <label className="flex items-start gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(event) => { markDirty(); setEnabled(event.target.checked); }}
                      className="mt-0.5 size-4 rounded border-slate-300 accent-[#1E90FF]"
                    />
                    Enable academic-only settings
                  </label>
                  <div>
                    <label htmlFor={`academic-subject-${community._id}`} className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">Academic subject</label>
                    <input
                      id={`academic-subject-${community._id}`}
                      value={subject}
                      maxLength={MAX_SUBJECT_LENGTH}
                      onChange={(event) => { markDirty(); setSubject(event.target.value); }}
                      required={enabled}
                      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-[#1E90FF] focus:ring-2 focus:ring-[#1E90FF]/15 dark:border-white/10 dark:bg-[#0B132B] dark:text-slate-100"
                    />
                    <p className="mt-1 text-[10px] text-slate-400">Up to {MAX_SUBJECT_LENGTH} characters.</p>
                  </div>
                  <div>
                    <label htmlFor={`academic-topic-${community._id}`} className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-200">Permitted topics</label>
                    <div className="flex gap-2">
                      <input
                        id={`academic-topic-${community._id}`}
                        value={newTopic}
                        maxLength={MAX_TOPIC_LENGTH}
                        onChange={(event) => setNewTopic(event.target.value)}
                        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addTopic(); } }}
                        placeholder="Add a discussion topic"
                        className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-[#1E90FF] focus:ring-2 focus:ring-[#1E90FF]/15 dark:border-white/10 dark:bg-[#0B132B] dark:text-slate-100"
                      />
                      <button type="button" onClick={addTopic} disabled={topics.length >= MAX_TOPICS || !newTopic.trim()} className="inline-flex min-h-10 items-center gap-1 rounded-xl bg-[#1E90FF] px-3 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">
                        <Plus size={14} aria-hidden="true" /> Add
                      </button>
                    </div>
                    <p className="mt-1 text-[10px] text-slate-400">{topics.length}/{MAX_TOPICS} topics, up to {MAX_TOPIC_LENGTH} characters each.</p>
                    {topics.length > 0 && (
                      <ul className="mt-2 flex flex-wrap gap-1.5">
                        {topics.map((topic, index) => (
                          <li key={`${topic}-${index}`} className="inline-flex max-w-full items-center gap-1 rounded-lg bg-white px-2 py-1 text-xs text-slate-700 dark:bg-[#0B132B] dark:text-slate-200">
                            <span className="break-words">{topic}</span>
                            <button type="button" onClick={() => { markDirty(); setTopics((current) => current.filter((_, itemIndex) => itemIndex !== index)); }} aria-label={`Remove ${topic}`} className="rounded p-0.5 text-slate-400 hover:text-rose-500">
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {formError && <p className="text-xs text-rose-700 dark:text-rose-300" role="alert">{formError}</p>}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button type="submit" disabled={saveMutation.isPending} className="inline-flex min-h-9 items-center gap-2 rounded-xl bg-[#1E90FF] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#187bcd] disabled:cursor-wait disabled:opacity-60">
                      {saveMutation.isPending && <Loader2 size={13} className="animate-spin" />}
                      {saveMutation.isPending ? "Saving…" : "Save settings"}
                    </button>
                    <button type="button" disabled={saveMutation.isPending} onClick={() => { setEditing(false); setDirty(false); setFormError(null); }} className="min-h-9 rounded-xl px-3 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-100 dark:hover:bg-white/5 disabled:opacity-50">Cancel</button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
