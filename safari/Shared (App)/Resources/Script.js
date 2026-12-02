const DOMAINS = ["youtube.com", "m.youtube.com", "youtube-nocookie.com"];

const COPY = {
    en: {
        title: "Musicless",
        subtitle: "Remove most background music from YouTube videos while keeping voices.",
        statusOn: "Musicless is enabled in Safari",
        statusOff: "Musicless is currently off in Safari",
        stepsHeading: "Set up in Safari",
        macSteps: [
            [{ text: "Open " }, { strong: "Safari Settings → Extensions" }, { text: "." }],
            [{ text: "Turn on " }, { strong: "Musicless" }, { text: "." }],
            [{ text: "Under Websites, allow " }, { domains: true }, { text: "." }]
        ],
        iosSteps: [
            [{ text: "Open " }, { strong: "Settings → Apps → Safari → Extensions" }, { text: "." }],
            [{ text: "Tap " }, { strong: "Musicless" }, { text: " and turn on " }, { strong: "Allow Extension" }, { text: "." }],
            [{ text: "Allow " }, { domains: true }, { text: "." }]
        ],
        domainJoin: ", ",
        domainLast: ", and ",
        openPreferences: "Open Safari Settings…",
        mobileTip: "Then open YouTube in Safari — tap the Musicless button in the video player and choose Turn on Musicless.",
        privacy: "Audio is processed privately on your device."
    },
    ar: {
        title: "بلا موسيقى",
        subtitle: "أزِل معظم موسيقى الخلفية من فيديوهات\u00a0YouTube مع إبقاء الأصوات البشرية.",
        statusOn: "ملحق «بلا موسيقى» مفعّل في Safari",
        statusOff: "ملحق «بلا موسيقى» متوقف حاليًا في Safari",
        stepsHeading: "الإعداد في Safari",
        macSteps: [
            [{ text: "افتح " }, { strong: "إعدادات Safari ← الملحقات" }, { text: "." }],
            [{ text: "فعِّل ملحق " }, { strong: "«بلا موسيقى»" }, { text: "." }],
            [{ text: "اسمح له بالعمل على " }, { domains: true }, { text: "." }]
        ],
        iosSteps: [
            [{ text: "افتح " }, { strong: "الإعدادات ← التطبيقات ← Safari ← الملحقات" }, { text: "." }],
            [{ text: "اختر " }, { strong: "«بلا موسيقى»" }, { text: " وفعِّل " }, { strong: "السماح بالملحق" }, { text: "." }],
            [{ text: "اسمح له بالعمل على " }, { domains: true }, { text: "." }]
        ],
        domainJoin: " و",
        domainLast: " و",
        openPreferences: "فتح إعدادات Safari…",
        mobileTip: "بعد ذلك افتح YouTube في Safari — اضغط زر «بلا موسيقى» داخل المشغّل واختر تفعيل «بلا موسيقى».",
        privacy: "يُعالج الصوت محليًا على جهازك بخصوصية."
    }
};

function appendDomains(parent, strings) {
    DOMAINS.forEach((domain, index) => {
        if (index > 0) {
            const sep = index === DOMAINS.length - 1 ? strings.domainLast : strings.domainJoin;
            parent.appendChild(document.createTextNode(sep));
        }
        const span = document.createElement("span");
        span.className = "domains";
        span.textContent = domain;
        parent.appendChild(span);
    });
}

function renderSteps(stepsEl, stepList, strings) {
    stepsEl.textContent = "";
    for (const parts of stepList) {
        const li = document.createElement("li");
        const body = document.createElement("span");
        body.className = "step-body";
        for (const part of parts) {
            if (part.domains) {
                appendDomains(body, strings);
            } else if (part.strong) {
                const strong = document.createElement("strong");
                strong.textContent = part.strong;
                body.appendChild(strong);
            } else {
                body.appendChild(document.createTextNode(part.text));
            }
        }
        li.appendChild(body);
        stepsEl.appendChild(li);
    }
}

function render({ platform, lang, enabled, version }) {
    const locale = lang === "ar" ? "ar" : "en";
    const strings = COPY[locale];

    document.documentElement.lang = locale;
    document.documentElement.dir = locale === "ar" ? "rtl" : "ltr";
    document.title = strings.title;

    document.body.classList.remove("platform-mac", "platform-ios");
    document.body.classList.add(platform === "mac" ? "platform-mac" : "platform-ios");

    document.getElementById("title").textContent = strings.title;
    document.getElementById("subtitle").textContent = strings.subtitle;
    document.getElementById("steps-heading").textContent = strings.stepsHeading;
    document.getElementById("open-preferences").textContent = strings.openPreferences;
    document.getElementById("mobile-tip").textContent = strings.mobileTip;
    document.getElementById("privacy").textContent = strings.privacy;

    const versionEl = document.getElementById("version");
    if (version) {
        versionEl.textContent = `v${version}`;
        versionEl.hidden = false;
    }

    const stepsEl = document.getElementById("steps");
    const stepList = platform === "mac" ? strings.macSteps : strings.iosSteps;
    renderSteps(stepsEl, stepList, strings);

    const pill = document.getElementById("status-pill");
    const statusText = document.getElementById("status-text");
    if (platform === "mac" && typeof enabled === "boolean") {
        pill.hidden = false;
        pill.classList.toggle("is-enabled", enabled);
        statusText.textContent = enabled ? strings.statusOn : strings.statusOff;
    } else {
        pill.hidden = true;
    }
}

window.musiclessInit = render;

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("open-preferences").addEventListener("click", () => {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.controller) {
            window.webkit.messageHandlers.controller.postMessage("open-preferences");
        }
    });
});
