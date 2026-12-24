export function renderTemplate(template, vars = {}) {
  if (!template) return "";
  return String(template).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key) => {
    const val = vars[key];
    return val !== undefined && val !== null ? String(val) : "";
  });
}

export function buildTemplateVars({ name = "", email = "", category = "", company = "" }) {
  const cleanName = String(name ?? "").trim();
  const firstName = cleanName ? cleanName.split(/\s+/)[0] : "";
  return {
    name: cleanName || "there",
    firstName: firstName || "there",
    email: String(email ?? "").trim(),
    category: String(category ?? "").trim(),
    company: String(company ?? "").trim(),
  };
}

function extractJsonObject(text) {
  const trimmed = String(text ?? "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("LLM did not return valid JSON.");
  }
}

export class EmailContentGenerator {
  constructor(config, fetchOverride = null) {
    this.config = config;
    this._fetch = fetchOverride ?? globalThis.fetch;
  }

  isConfigured() {
    return Boolean(this.config.llm?.apiKey);
  }

  /** Generic chat completion (used by the Jarvis assistant router). Returns content text. */
  async chat(messages, { temperature = 0.4 } = {}) {
    if (!this.isConfigured()) throw new Error("LLM not configured (set GROQ_API_KEY or XAI_API_KEY).");
    const res = await this._fetch(`${this.config.llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.llm.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: this.config.llm.model, temperature, messages }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `LLM HTTP ${res.status}`);
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error("LLM returned no content.");
    return String(content);
  }

  async generateStepEmail({
    recipient,
    categoryName = "",
    strategy,
    step,
    stepIndex,
    sentHistory = [],
  }) {
    const vars = buildTemplateVars({
      name: recipient.name,
      email: recipient.email,
      category: categoryName,
      company: recipient.company,
    });

    const fallbackSubject =
      renderTemplate(step.subjectTemplate, vars) ||
      `Follow up${categoryName ? ` (${categoryName})` : ""}`;
    const fallbackText =
      renderTemplate(step.bodyTemplate, vars) ||
      `Hi ${vars.firstName},\n\nJust following up on my previous note.\n\nBest regards`;
    const fallbackHtml = step.htmlTemplate ? renderTemplate(step.htmlTemplate, vars) : null;

    const shouldUseAi = Boolean(this.isConfigured() && (strategy.useAi || step.aiPrompt));
    if (!shouldUseAi) {
      return {
        subject: fallbackSubject,
        text: fallbackText,
        ...(fallbackHtml ? { html: fallbackHtml } : {}),
        generatedBy: "template",
      };
    }

    const previousSummary =
      sentHistory.length > 0
        ? sentHistory
            .map(
              (h, idx) =>
                `Email #${idx + 1} (${h.sentAt}): Subject="${h.subject}" | Body="${h.bodyPreview || ""}"`
            )
            .join("\n")
        : "None (this is the first email in the sequence).";

    const systemPrompt = [
      "You write concise, natural, human-sounding outreach and follow-up emails.",
      "Every follow-up must take a genuinely fresh angle and never repeat earlier wording.",
      "Return ONLY valid JSON with keys: \"subject\" (string) and \"text\" (plain-text body string).",
    ].join(" ");

    const userPrompt = [
      `Recipient Name: ${recipient.name || "Unknown"}`,
      `Recipient Email: ${recipient.email}`,
      categoryName ? `Category/Group: ${categoryName}` : null,
      strategy.aiContext ? `Campaign Context: ${strategy.aiContext}` : null,
      `Step ${stepIndex + 1} of ${strategy.steps.length} (Delay label: ${step.delayLabel})`,
      step.aiPrompt ? `Goal for this email: ${step.aiPrompt}` : null,
      step.subjectTemplate ? `Reference subject idea: ${fallbackSubject}` : null,
      step.bodyTemplate ? `Reference message idea: ${fallbackText}` : null,
      `Previously sent emails to this recipient:\n${previousSummary}`,
      "Write a personalized email that feels distinct from all previously sent emails.",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const res = await this._fetch(`${this.config.llm.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.llm.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.config.llm.model,
          temperature: 0.8,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(20000),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `LLM HTTP ${res.status}`);
      }
      const content = data?.choices?.[0]?.message?.content;
      const parsed = extractJsonObject(content);
      if (!parsed?.subject || !parsed?.text) {
        throw new Error("Missing subject/text in LLM JSON output");
      }

      return {
        subject: String(parsed.subject).trim(),
        text: String(parsed.text).trim(),
        generatedBy: `${this.config.llm.provider}:${this.config.llm.model}`,
      };
    } catch (err) {
      console.warn(`[llm] Falling back to template for ${recipient.email}: ${err.message}`);
      return {
        subject: fallbackSubject,
        text: fallbackText,
        ...(fallbackHtml ? { html: fallbackHtml } : {}),
        generatedBy: "template-fallback",
        llmError: err.message,
      };
    }
  }
}
