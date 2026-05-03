import i18n from "i18next";
import { initReactI18next } from "react-i18next";

// ─── i18n setup ────────────────────────────────────────────────────────────
// Basic two-language (en + ar) dictionary for the public surfaces of the
// app: the landing page and the authentication / login screen. Other parts
// of the UI (parent dashboard, child chat) are intentionally NOT covered
// here yet — they ship in a follow-up so this file stays a focused, easily
// auditable seed.
//
// Usage from any React component:
//
//   import { useTranslation } from "react-i18next";
//   const { t, i18n } = useTranslation();
//   <h1>{t("landing.hero.title")}</h1>
//   i18n.changeLanguage("ar");
//
// Initialization side-effect: importing this module once at app boot
// (see main.tsx → `import "./i18n.js"`) registers the resources with the
// react-i18next provider. There is no separate <I18nextProvider> needed
// because initReactI18next wires the default singleton.
//
// RTL note: Arabic is right-to-left. Switching `document.dir` based on
// the active language is a UI concern and lives wherever the language
// switcher renders; this file just supplies the strings.

const resources = {
  en: {
    translation: {
      common: {
        appName: "Family Chat",
        loading: "Loading…",
      },
      landing: {
        badge: "AI safety engine for kids' chats",
        hero: {
          title: "Conversations that keep kids",
          titleHighlight: "safe",
          titleSuffix: "— in any language.",
          description:
            "Family Chat moderates every message in real time across English, Arabic, and Arabizi. Bullying, grooming, and personal-info leaks are flagged before they ever reach the other side.",
          ctaPrimary: "Get Started",
          ctaSecondary: "How it works",
          footnote: "No app to install. Works in any modern browser.",
        },
        howItWorks: {
          sectionTitle: "How it works",
          sectionSubtitle:
            "One pipeline, three layers of protection — running before any message or image is delivered.",
          stepLabel: "Step",
          steps: {
            bilingual: {
              title: "Bilingual moderation",
              body: "Every message is scanned in English, Arabic, and Arabizi (Latin-script Arabic). Slang and code-switching are understood — not just keyword-matched.",
            },
            alerts: {
              title: "Instant parent alerts",
              body: "When the AI flags something serious — grooming, threats, shared phone numbers or addresses — the parent dashboard lights up the same second, with an English translation attached.",
            },
            images: {
              title: "Image scanning, too",
              body: "Photos are run through a vision moderator before they ever land in the chat. Anything unsafe never reaches the other child — and a parent alert fires automatically.",
            },
          },
        },
        closing: {
          title: "Ready to start a safer conversation?",
          description:
            "Sign in as a parent to review alerts, or as a child to start chatting. No setup, no install.",
          cta: "Get Started",
        },
      },
      auth: {
        title: "Sign in",
        subtitle:
          "This is a mock login for the demo. Pick a role and any ids you'd like to test with.",
        roleLegend: "I'm signing in as",
        roles: {
          parent: {
            label: "Parent",
            description: "Review alerts and connection requests",
          },
          child: {
            label: "Child",
            description: "Chat with a friend",
          },
        },
        fields: {
          displayName: "Display name (optional)",
          displayNamePlaceholder: "Alice",
          userId: "Your user id",
          userIdPlaceholderParent: "parent-1",
          userIdPlaceholderChild: "child-a",
          partnerId: "Chat partner id",
          partnerIdPlaceholder: "child-b",
        },
        submit: "Continue",
        signedInAs: "Signed in as",
        signOut: "Sign out",
        errors: {
          userIdRequired: "Please enter a user id.",
          partnerIdRequired: "Children need a chat partner id to start chatting.",
          generic: "Couldn't sign in.",
        },
      },
    },
  },
  ar: {
    translation: {
      common: {
        appName: "دردشة العائلة",
        loading: "جارٍ التحميل…",
      },
      landing: {
        badge: "محرك ذكاء اصطناعي لحماية محادثات الأطفال",
        hero: {
          title: "محادثات تحافظ على سلامة الأطفال",
          titleHighlight: "آمنة",
          titleSuffix: "— بأي لغة.",
          description:
            "تراقب «دردشة العائلة» كل رسالة في الوقت الفعلي بالإنجليزية والعربية والعربيزي. يتم رصد التنمر والاستدراج وتسريب المعلومات الشخصية قبل أن تصل إلى الطرف الآخر.",
          ctaPrimary: "ابدأ الآن",
          ctaSecondary: "كيف يعمل",
          footnote: "لا حاجة لتثبيت تطبيق. يعمل على أي متصفح حديث.",
        },
        howItWorks: {
          sectionTitle: "كيف يعمل",
          sectionSubtitle:
            "خط حماية واحد بثلاث طبقات — يعمل قبل أن تُرسَل أي رسالة أو صورة.",
          stepLabel: "خطوة",
          steps: {
            bilingual: {
              title: "مراقبة ثنائية اللغة",
              body: "يتم فحص كل رسالة بالإنجليزية والعربية والعربيزي (العربية المكتوبة بحروف لاتينية). يفهم النظام العاميّة والتنقل بين اللغات، وليس مجرد البحث عن كلمات مفتاحية.",
            },
            alerts: {
              title: "تنبيهات فورية لولي الأمر",
              body: "عندما يرصد الذكاء الاصطناعي أمرًا خطيرًا — استدراجًا أو تهديدًا أو مشاركة أرقام هواتف أو عناوين — تظهر التنبيهات في لوحة ولي الأمر فورًا مع ترجمة إنجليزية مرفقة.",
            },
            images: {
              title: "فحص الصور أيضًا",
              body: "تمر الصور عبر نظام فحص بصري قبل ظهورها في المحادثة. أي محتوى غير آمن لا يصل إلى الطفل الآخر — ويُرسَل تنبيه فوري لولي الأمر.",
            },
          },
        },
        closing: {
          title: "جاهز لبدء محادثة أكثر أمانًا؟",
          description:
            "سجّل الدخول كولي أمر لمراجعة التنبيهات، أو كطفل لبدء الدردشة. بدون إعداد ولا تثبيت.",
          cta: "ابدأ الآن",
        },
      },
      auth: {
        title: "تسجيل الدخول",
        subtitle:
          "هذا تسجيل دخول تجريبي. اختر دورًا وأي معرّفات تريد تجربتها.",
        roleLegend: "أُسجِّل الدخول بصفتي",
        roles: {
          parent: {
            label: "ولي أمر",
            description: "مراجعة التنبيهات وطلبات التواصل",
          },
          child: {
            label: "طفل",
            description: "الدردشة مع صديق",
          },
        },
        fields: {
          displayName: "الاسم الظاهر (اختياري)",
          displayNamePlaceholder: "علياء",
          userId: "معرّف المستخدم",
          userIdPlaceholderParent: "parent-1",
          userIdPlaceholderChild: "child-a",
          partnerId: "معرّف صديق المحادثة",
          partnerIdPlaceholder: "child-b",
        },
        submit: "متابعة",
        signedInAs: "مسجّل الدخول باسم",
        signOut: "تسجيل الخروج",
        errors: {
          userIdRequired: "الرجاء إدخال معرّف المستخدم.",
          partnerIdRequired: "يحتاج الطفل إلى معرّف صديق محادثة لبدء الدردشة.",
          generic: "تعذّر تسجيل الدخول.",
        },
      },
    },
  },
};

i18n
  .use(initReactI18next)
  .init({
    resources,
    lng: "en",
    fallbackLng: "en",
    // Namespacing: we keep one default "translation" namespace and use
    // dotted keys (e.g. "landing.hero.title") instead of multiple ns'es.
    // Simpler for a small app, easy to split later if needed.
    defaultNS: "translation",
    interpolation: {
      // React already escapes output, so disabling i18next's own escaping
      // avoids double-escaping (e.g. apostrophes rendering as &#39;).
      escapeValue: false,
    },
    returnNull: false,
  });

export default i18n;
