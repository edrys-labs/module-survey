const surveyContainer = document.getElementById("surveyContainer");
const startScreen = document.getElementById("startScreen");
const resultsContainer = document.getElementById("resultsContainer");
const fieldSelectionContainer = document.getElementById("fieldSelectionContainer");
const chartsContainer = document.getElementById("chartsContainer");
const startSurveyBtn = document.getElementById("startSurveyBtn");
const loadResultsBtn = document.getElementById("loadResultsBtn");
const retryBtn = document.getElementById("retryBtn");
const startMessage = document.getElementById("startMessage");
const badge = document.getElementById("badge");
const surveyTitle = document.getElementById("surveyTitle");
const surveyDescription = document.getElementById("surveyDescription");
const surveySize = document.getElementById("surveySize");

// One view at a time, toggled with `hidden`
const views = {
    start: startScreen,
    survey: surveyContainer,
    results: resultsContainer,
    fields: fieldSelectionContainer,
    charts: chartsContainer
};

// The classroom's theme (edrys.js puts it on <html>), the OS preference when opened on its own
const darkMode = window.matchMedia("(prefers-color-scheme: dark)");
function isDark() {
    const theme = document.documentElement.dataset.theme;
    return theme ? theme === "dark" : darkMode.matches;
}

// Message peers send when they complete the survey: { id, surveyId, data: <SurveyJS result> }
const SUBJECT_COMPLETED = "surveyCompleted";
// The station's reply to the sender once it stored a result: { id }
const SUBJECT_STORED = "surveyStored";
// Without a reply in this time the answer counts as not received
const ACK_TIMEOUT = 5000;
const DB_NAME = "edrysSurveyDB";
const RESULTS_PER_PAGE = 10;

const db = new Dexie(DB_NAME);
db.version(1).stores({
    results: "id, timestamp, data, classroomId"
});
// Results are kept per survey (surveyId: hash of the survey JSON). Rows from
// version 1 have no surveyId and are not listed.
db.version(2).stores({
    results: "id, timestamp, classroomId, [classroomId+surveyId]"
});

let currentSurvey = null;
let currentResults = [];
let activeCharts = [];
// the fields of the charts on screen
let chartFields = null;
let availableFields = {};
// Field keys listed in the field selection; checkboxes refer to them by index
let selectableFields = [];
let currentPage = 1;
let teacherLocale = false;
// [button, badge, message, vars] keys of the config error on screen, drawn again when the language changes
let configError = null;

// Submission state of this user, kept per survey with Edrys.setItem
let surveyKey = "";       // identifies the configured survey (hash of its JSON)
let allowRetake = false;
let pending = null;       // { id, data }: sent, not yet confirmed by the station
let submitted = false;
let sendFailed = false;
let ackTimer = null;

// Answers and their keys come from peers: escape everything put into HTML
function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[c]);
}

// A survey result is a plain object of answers
function isAnswers(data) {
    return data !== null && typeof data === "object" && !Array.isArray(data);
}

function surveyQuestion(fieldKey) {
    return currentSurvey ? currentSurvey.getQuestionByName(fieldKey) : null;
}

function fieldTitle(fieldKey) {
    const question = surveyQuestion(fieldKey);
    if (question && question.title) return question.title;
    return fieldKey.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase());
}

// How the answers to a question are charted, from its SurveyJS type:
// 'categorical' (pie), 'multiple' (bar per option), 'rating' (bar per scale value),
// 'numerical' (histogram), or null when they can't be charted (free text, matrices, ...)
function chartKind(fieldKey, value) {
    const question = surveyQuestion(fieldKey);
    if (question) {
        switch (question.getType()) {
            case "radiogroup":
            case "dropdown":
            case "boolean":
            case "imagepicker":
                return Array.isArray(value) ? "multiple" : "categorical";
            case "checkbox":
            case "tagbox":
                return "multiple";
            case "rating":
                return "rating";
            case "text":
                return ["number", "range"].includes(question.inputType) ? "numerical" : null;
            default:
                return null;
        }
    }

    // Not in the current survey (e.g. an answer to an older version): guess from the value
    if (typeof value === "number") return "numerical";
    if (Array.isArray(value)) return "multiple";
    if (typeof value === "string" || typeof value === "boolean") return "categorical";
    return null;
}

// All values of a rating question's scale, so unused values show as 0
function ratingScale(fieldKey) {
    const question = surveyQuestion(fieldKey);
    if (!question) return [];
    if (question.rateValues && question.rateValues.length > 0) {
        return question.rateValues.map(item => String(item.value));
    }
    const scale = [];
    const step = question.rateStep > 0 ? question.rateStep : 1;
    for (let value = question.rateMin; value <= question.rateMax && scale.length < 100; value += step) {
        scale.push(String(value));
    }
    return scale;
}

// One distinct colour per category
function chartColors(count) {
    return Array.from({ length: count }, (_, i) => `hsl(${Math.round(i * 360 / count)}, 65%, 55%)`);
}

// Chart text, grid and slice borders in the module's colours
function applyChartTheme() {
    const colors = getComputedStyle(document.documentElement);
    const color = (name) => colors.getPropertyValue(name).trim();
    Chart.defaults.color = color("--edrys-text");
    Chart.defaults.borderColor = color("--edrys-line");
    return {
        background: color("--edrys-bg"),
        bar: color("--edrys-primary")
    };
}

function show(view) {
    Object.entries(views).forEach(([name, element]) => {
        element.hidden = name !== view;
    });
}

// The label of a button that also holds an icon
function setButtonText(button, text) {
    button.querySelector(".text").textContent = text;
}

// kind: "on", "off" or "wait"
function setBadge(kind, text) {
    badge.className = `edrys-pill ${{ on: "ok", off: "error", wait: "" }[kind]}`;
    badge.textContent = text;
}

// SurveyJS colours taken from the page's variables, so the survey looks like
// the rest of the module and follows its light/dark switch
const SURVEY_COLORS = {
    "--sjs-font-family": "inherit",
    "--sjs-corner-radius": "7px",
    "--sjs-general-backcolor": "var(--background-alt)",
    "--sjs-general-backcolor-dark": "var(--background)",
    "--sjs-general-backcolor-dim": "transparent",
    "--sjs-general-backcolor-dim-light": "var(--background)",
    "--sjs-general-backcolor-dim-dark": "var(--background)",
    "--sjs-general-forecolor": "var(--text-main)",
    "--sjs-general-forecolor-light": "var(--text-muted)",
    "--sjs-general-dim-forecolor": "var(--text-main)",
    "--sjs-general-dim-forecolor-light": "var(--text-muted)",
    "--sjs-primary-backcolor": "var(--edrys-primary)",
    "--sjs-primary-backcolor-dark": "var(--edrys-primary)",
    "--sjs-primary-backcolor-light": "color-mix(in srgb, var(--edrys-primary) 15%, transparent)",
    "--sjs-primary-forecolor": "var(--edrys-on-primary)",
    "--sjs-primary-forecolor-light": "color-mix(in srgb, var(--edrys-on-primary) 25%, transparent)",
    "--sjs-secondary-backcolor": "var(--edrys-primary)",
    "--sjs-secondary-backcolor-light": "color-mix(in srgb, var(--edrys-primary) 10%, transparent)",
    "--sjs-secondary-backcolor-semi-light": "color-mix(in srgb, var(--edrys-primary) 25%, transparent)",
    "--sjs-border-default": "var(--line)",
    "--sjs-border-light": "var(--line)",
    "--sjs-border-inside": "var(--line)",
    "--sjs-shadow-small": "0 0 0 1px var(--line)",
    "--sjs-shadow-medium": "0 0 0 1px var(--line)",
    "--sjs-shadow-inner": "inset 0 0 0 1px var(--line)",
    "--sjs-font-surveytitle-color": "var(--text-bright)"
};

// SurveyJS's light or dark theme, in the page's colours
function applySurveyTheme() {
    if (!currentSurvey) return;
    const theme = isDark() ? SurveyTheme.DefaultDark : SurveyTheme.DefaultLight;
    currentSurvey.applyTheme({
        ...theme,
        cssVariables: { ...theme.cssVariables, ...SURVEY_COLORS }
    });
}

function renderSurvey(surveyJson) {
    const survey = new Survey.Model(surveyJson);
    currentSurvey = survey;
    // a locale set in the survey JSON is the teacher's choice
    teacherLocale = Boolean(surveyJson.locale);
    if (!teacherLocale) survey.locale = surveyLocale();

    applySurveyTheme();
    survey.render(surveyContainer);
    showIntro(survey);

    survey.onComplete.add((result) => {
        pending = { id: newSubmissionId(), data: result.data };
        saveSubmissionState();
        sendPending();
    });
}

// The intro card: the survey's title, description and size
function showIntro(survey) {
    surveyTitle.textContent = survey.title || t("survey");

    surveyDescription.textContent = survey.description || "";
    surveyDescription.hidden = !survey.description;

    const questions = survey.getAllQuestions(true).length;
    const pages = survey.visiblePages.length;
    let size = questions === 1 ? t("oneQuestion") : t("questions", { n: questions });
    if (pages > 1) size = t("onPages", { size, pages });
    surveySize.textContent = size;
    surveySize.hidden = questions === 0;
}

// djb2: a short, stable key for the configured survey. Also identifies its
// results, so two surveys in a class (or an edited one) don't mix.
function hashString(text) {
    let hash = 5381;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(36);
}

// crypto.randomUUID needs a secure context, which a module origin may not be
function newSubmissionId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function storageKey(name) {
    return `survey.${surveyKey}.${name}`;
}

// localStorage can be unavailable (blocked site data): then the state lasts until reload
function loadSubmissionState() {
    try {
        pending = JSON.parse(Edrys.getItem(storageKey("pending")) || "null");
        submitted = Edrys.getItem(storageKey("submitted")) === "true";
    } catch (error) {
        console.warn("Could not read the submission state:", error);
    }
}

function saveSubmissionState() {
    try {
        Edrys.setItem(storageKey("pending"), pending ? JSON.stringify(pending) : "");
        Edrys.setItem(storageKey("submitted"), submitted ? "true" : "");
    } catch (error) {
        console.warn("Could not save the submission state:", error);
    }
}

// Send the pending answer; the station confirms with SUBJECT_STORED
function sendPending() {
    if (!pending) return;
    sendFailed = false;
    Edrys.sendMessage(SUBJECT_COMPLETED, { id: pending.id, surveyId: surveyKey, data: pending.data });

    clearTimeout(ackTimer);
    ackTimer = setTimeout(() => {
        sendFailed = true;
        updateStartScreen();
    }, ACK_TIMEOUT);
    // The start screen shows how sending goes
    updateStartScreen();
    show("start");
}

function confirmStored(id) {
    if (!pending || pending.id !== id) return;
    clearTimeout(ackTimer);
    pending = null;
    submitted = true;
    sendFailed = false;
    saveSubmissionState();
    updateStartScreen();
}

function setStartMessage(text, isError = false) {
    startMessage.textContent = text;
    startMessage.classList.toggle("error", isError);
}

// Start button, retry button, badge and message from the submission state
function updateStartScreen() {
    if (!currentSurvey) return;

    const done = submitted && !allowRetake;
    startSurveyBtn.disabled = Boolean(pending) || done;
    setButtonText(startSurveyBtn, done ? t("submittedButton") : t("start"));
    retryBtn.hidden = !(pending && sendFailed);

    if (pending && sendFailed) {
        setBadge("off", t("notReceived"));
        setStartMessage(t("notReceivedMessage"), true);
    } else if (pending) {
        setBadge("wait", t("sending"));
        setStartMessage(t("sendingMessage"));
    } else if (submitted) {
        setBadge("on", t("submitted"));
        setStartMessage(allowRetake ? t("submittedButton") : "");
    } else {
        setBadge("wait", t("notSubmitted"));
        setStartMessage("");
    }
}

// The survey can't be shown: say why and what to change
function showConfigError(button, badgeText, message, vars) {
    configError = [button, badgeText, message, vars];
    setButtonText(startSurveyBtn, t(button));
    setBadge("off", t(badgeText));
    setStartMessage(t(message, vars), true);
}

function analyzeResults(results) {
    if (!results || results.length === 0) return {};

    const analysis = {};

    results.filter(result => isAnswers(result.data)).forEach(result => {
        const data = result.data;

        Object.keys(data).forEach(questionKey => {
            const value = data[questionKey];
            const kind = chartKind(questionKey, value);
            if (!kind) return;

            if (!analysis[questionKey]) {
                analysis[questionKey] = {
                    type: kind,
                    values: [],
                    counts: {}
                };
            }
            const field = analysis[questionKey];
            // Mixed answers (e.g. after the survey changed): keep those of the first kind
            if (field.type !== kind) return;

            if (kind === 'numerical') {
                const number = Number(value);
                if (Number.isFinite(number)) field.values.push(number);
                return;
            }

            field.values.push(value);
            const items = Array.isArray(value) ? value : [value];
            items.forEach(item => {
                const key = String(item);
                field.counts[key] = (field.counts[key] || 0) + 1;
            });
        });
    });

    return analysis;
}

function createChart(containerId, questionKey, analysis) {
    const canvas = document.createElement('canvas');
    canvas.id = `chart-${questionKey}`;
    document.getElementById(containerId).appendChild(canvas);

    const ctx = canvas.getContext('2d');
    const theme = applyChartTheme();

    if (analysis.type === 'categorical') {
        // Create pie chart for single-choice answers
        const labels = Object.keys(analysis.counts);
        const data = Object.values(analysis.counts);

        const chart = new Chart(ctx, {
            type: 'pie',
            data: {
                labels: labels,
                datasets: [{
                    data: data,
                    backgroundColor: chartColors(labels.length),
                    borderWidth: 2,
                    borderColor: theme.background
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: {
                        position: 'bottom'
                    },
                    tooltip: {
                        callbacks: {
                            label: function(context) {
                                const total = context.dataset.data.reduce((a, b) => a + b, 0);
                                const percentage = ((context.parsed / total) * 100).toFixed(1);
                                return `${context.label}: ${context.parsed} (${percentage}%)`;
                            }
                        }
                    }
                }
            }
        });

        activeCharts.push(chart);

    } else if (analysis.type === 'multiple') {
        // Bar per option, most chosen first (answers can pick several, so no pie)
        const options = Object.keys(analysis.counts).sort((a, b) => analysis.counts[b] - analysis.counts[a]);
        activeCharts.push(createBarChart(ctx, options, options.map(option => analysis.counts[option]), theme.bar));

    } else if (analysis.type === 'rating') {
        // Bar per value of the scale, unused values included
        const scale = ratingScale(questionKey);
        const extra = Object.keys(analysis.counts).filter(value => !scale.includes(value)).sort((a, b) => a - b);
        const labels = [...scale, ...extra];
        activeCharts.push(createBarChart(ctx, labels, labels.map(value => analysis.counts[value] || 0), theme.bar));

    } else if (analysis.type === 'numerical') {
        // Create histogram for numerical data
        const values = analysis.values;
        const min = Math.min(...values);
        const max = Math.max(...values);
        const range = max - min;

        let bins = [];
        let binLabels = [];

        if (range === 0) {
            // All answers are equal: one bar
            bins = [values.length];
            binLabels = [String(min)];
        } else {
            const binCount = Math.min(10, Math.max(3, Math.ceil(Math.sqrt(values.length))));
            const binSize = range / binCount;

            for (let i = 0; i < binCount; i++) {
                const binStart = min + i * binSize;
                const binEnd = min + (i + 1) * binSize;
                bins[i] = 0;
                binLabels[i] = `${binStart.toFixed(1)}-${binEnd.toFixed(1)}`;
            }

            values.forEach(value => {
                const binIndex = Math.min(Math.floor((value - min) / binSize), binCount - 1);
                bins[binIndex]++;
            });
        }

        activeCharts.push(createBarChart(ctx, binLabels, bins, theme.bar));
    }
}

function createBarChart(ctx, labels, data, color) {
    return new Chart(ctx, {
        type: 'bar',
        data: {
            labels: labels,
            datasets: [{
                label: t('responses'),
                data: data,
                backgroundColor: color
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: {
                        stepSize: 1
                    }
                }
            },
            plugins: {
                legend: {
                    display: false
                }
            }
        }
    });
}

// Back button and title of a result view, plus optional action buttons
function viewBar(backAction, backLabel, title, actions = "") {
    return `
        <div class="view-bar">
            <button class="back-btn" data-action="${backAction}">
                <span class="oi" data-glyph="arrow-left" aria-hidden="true"></span>${backLabel}
            </button>
            <h2>${title}</h2>
            ${actions ? `<div class="actions">${actions}</div>` : ""}
        </div>
    `;
}

function showFieldSelectionInterface() {
    const bar = viewBar("show-results", t("backToResults"), t("selectFieldsTitle"));

    if (!currentResults || currentResults.length === 0) {
        fieldSelectionContainer.innerHTML = bar + `<p class="empty">${t("noData")}</p>`;
        show("fields");
        return;
    }

    // Analyze available fields
    availableFields = analyzeResults(currentResults);
    selectableFields = Object.keys(availableFields).filter(key => availableFields[key].values.length > 0);

    if (selectableFields.length === 0) {
        fieldSelectionContainer.innerHTML = bar + `<p class="empty">${t("noChartable")}</p>`;
        show("fields");
        return;
    }

    let html = bar;
    html += `
        <p class="muted">${t("chooseFields")}</p>

        <div class="selection-actions">
            <button data-action="select-all">${t("selectAll")}</button>
            <button data-action="select-none">${t("selectNone")}</button>
        </div>

        <div class="field-list">
    `;

    selectableFields.forEach((fieldKey, index) => {
        const field = availableFields[fieldKey];
        const responseCount = field.values.length;
        let typeDescription = '';

        switch(field.type) {
            case 'categorical':
                const uniqueValues = Object.keys(field.counts).length;
                typeDescription = t('categorical', { n: uniqueValues });
                break;
            case 'numerical':
                const min = Math.min(...field.values);
                const max = Math.max(...field.values);
                typeDescription = t('numerical', { min, max });
                break;
            case 'multiple':
                const totalOptions = Object.keys(field.counts).length;
                typeDescription = t('multiple', { n: totalOptions });
                break;
            case 'rating':
                const scale = ratingScale(fieldKey);
                typeDescription = scale.length > 0 ? t('ratingRange', { min: scale[0], max: scale[scale.length - 1] }) : t('rating');
                break;
        }

        html += `
            <div class="field-item">
                <input type="checkbox" id="field-${index}" value="${index}" checked>
                <label for="field-${index}">${escapeHtml(fieldTitle(fieldKey))}</label>
                <div class="field-info">${escapeHtml(typeDescription)} • ${t('responseCount', { n: responseCount })}</div>
            </div>
        `;
    });

    html += `
        </div>
        <p class="selection-error" role="alert"></p>
        <button data-action="generate-selected">
            <span class="oi" data-glyph="bar-chart" aria-hidden="true"></span>${t("generateSelected")}
        </button>
    `;

    fieldSelectionContainer.innerHTML = html;
    show("fields");
}

function selectAllFields(selectAll) {
    const checkboxes = fieldSelectionContainer.querySelectorAll('input[type="checkbox"]');
    checkboxes.forEach(checkbox => {
        checkbox.checked = selectAll;
    });
}

function generateSelectedCharts() {
    const selectedFields = [];
    const checkboxes = fieldSelectionContainer.querySelectorAll('input[type="checkbox"]:checked');

    checkboxes.forEach(checkbox => {
        selectedFields.push(selectableFields[Number(checkbox.value)]);
    });

    if (selectedFields.length === 0) {
        fieldSelectionContainer.querySelector(".selection-error").textContent = t("selectAtLeastOne");
        return;
    }

    generateChartsForFields(selectedFields);
}

function generateChartsForFields(selectedFields) {
    chartFields = selectedFields;

    // Destroy existing charts
    activeCharts.forEach(chart => chart.destroy());
    activeCharts = [];

    let html = viewBar("show-field-selection", t("backToFields"), t("chartsTitle"));
    html += `<p class="muted">${t("generatedFrom", { responses: currentResults.length, fields: selectedFields.length })}</p>`;

    selectedFields.forEach((fieldKey, index) => {
        html += `
            <div class="chart-container">
                <h3>${escapeHtml(fieldTitle(fieldKey))}</h3>
                <div class="chart-wrapper">
                    <div id="chart-container-${index}"></div>
                </div>
            </div>
        `;
    });

    chartsContainer.innerHTML = html;
    show("charts");

    selectedFields.forEach((fieldKey, index) => {
        const questionAnalysis = availableFields[fieldKey];
        if (questionAnalysis) {
            createChart(`chart-container-${index}`, fieldKey, questionAnalysis);
        }
    });
}

function displayResultsPage(page = 1) {
    const totalResults = currentResults.length;
    const totalPages = Math.ceil(totalResults / RESULTS_PER_PAGE);
    const startIndex = (page - 1) * RESULTS_PER_PAGE;
    const endIndex = Math.min(startIndex + RESULTS_PER_PAGE, totalResults);
    const pageResults = currentResults.slice(startIndex, endIndex);

    // Generate Charts only if there are results
    const chartsButton = totalResults > 0
        ? `<button data-action="field-selection"><span class="oi" data-glyph="bar-chart" aria-hidden="true"></span>${t("generateCharts")}</button>`
        : "";
    let html = viewBar("show-start", t("back"), t("resultsTitle"), chartsButton);
    html += `<p class="muted">${t("classroom")} <code>${escapeHtml(Edrys.class_id)}</code></p>`;

    if (totalResults === 0) {
        html += `<p class="empty">${t("noResults")}</p>`;
    } else {
        // Pagination info
        html += `<p class="muted pagination-info">${t("showing", { from: startIndex + 1, to: endIndex, total: totalResults, page, pages: totalPages })}</p>`;

        // Results list
        html += '<div class="results-list">';
        pageResults.forEach((result, index) => {
            const globalIndex = startIndex + index + 1;
            html += `
                <div class="result-item">
                    <h3>${t("response", { n: globalIndex })}</h3>
                    <p><strong>${t("timestamp")}</strong> ${escapeHtml(new Date(result.timestamp).toLocaleString())}</p>
                    <p><strong>${t("from")}</strong> ${escapeHtml(senderLabel(result))}</p>
                    <details>
                        <summary>${t("viewData")}</summary>
                        <pre>${escapeHtml(JSON.stringify(result.data, null, 2))}</pre>
                    </details>
                </div>
            `;
        });
        html += '</div>';

        // Pagination controls
        if (totalPages > 1) {
            html += `<nav class="pagination-controls" aria-label="${t("resultPages")}">`;

            // Previous button
            if (page > 1) {
                html += `<button data-action="page" data-page="${page - 1}"><span class="oi" data-glyph="chevron-left" aria-hidden="true"></span>${t("previous")}</button>`;
            }

            // Page numbers
            for (let i = 1; i <= totalPages; i++) {
                if (i === page) {
                    html += `<button aria-current="page" disabled>${i}</button>`;
                } else {
                    html += `<button data-action="page" data-page="${i}">${i}</button>`;
                }
            }

            // Next button
            if (page < totalPages) {
                html += `<button data-action="page" data-page="${page + 1}">${t("next")}<span class="oi" data-glyph="chevron-right" aria-hidden="true"></span></button>`;
            }

            html += '</nav>';
        }
    }

    resultsContainer.innerHTML = html;
    show("results");
}

// Who sent a result; results stored before `sender` was kept show "unknown"
function senderLabel(result) {
    if (!result.sender) return t("unknown");
    return result.senderRole ? `${result.sender} (${result.senderRole})` : result.sender;
}

function goToPage(page) {
    currentPage = page;
    displayResultsPage(page);
}

async function loadAndDisplayResults() {
    try {
        const currentClassroomId = Edrys.class_id;
        const results = await db.results
            .where('[classroomId+surveyId]')
            .equals([currentClassroomId, surveyKey])
            .toArray();

        currentResults = results;

        // Sort by timestamp in descending order (newest first)
        results.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

        // Reset to first page and display
        currentPage = 1;
        displayResultsPage(1);

    } catch (error) {
        console.error("Error loading results:", error);
        resultsContainer.innerHTML = viewBar("show-start", t("back"), t("resultsTitle")) +
            `<p class="empty">${t("loadError", { error: escapeHtml(error.message) })}</p>`;
        show("results");
    }
}

// The survey JSON from the station settings: a JSON string (settings form) or
// an already parsed object (YAML in the config editor). null if not set.
function readSurveyConfig() {
    const survey = (Edrys.module.stationConfig || {}).survey;
    if (!survey) return null;
    return typeof survey === "string" ? JSON.parse(survey) : survey;
}

// Event listeners (the start button is only enabled once a survey is rendered)
startSurveyBtn.addEventListener('click', () => {
    // With allowRetake, start a fresh copy of the completed survey
    if (currentSurvey.state === "completed") {
        currentSurvey.clear(true, true);
    }
    show("survey");
});

retryBtn.addEventListener('click', sendPending);

loadResultsBtn.addEventListener('click', loadAndDisplayResults);

// Charts take their colours when drawn: draw open ones again
function applyTheme() {
    applySurveyTheme();
    if (!chartsContainer.hidden && chartFields) generateChartsForFields(chartFields);
}

darkMode.addEventListener('change', applyTheme);
// onTheme is missing in edrys.js before the themes came
Edrys.onTheme?.(applyTheme);

// Texts set from JavaScript are drawn again; the open view keeps its place
Edrys.onLanguage?.(() => {
    translatePage();
    if (currentSurvey) {
        if (!teacherLocale) currentSurvey.locale = surveyLocale();
        showIntro(currentSurvey);
    }
    if (configError) showConfigError(...configError);
    else updateStartScreen();

    if (!resultsContainer.hidden) {
        displayResultsPage(currentPage);
    } else if (!fieldSelectionContainer.hidden) {
        const checked = [...fieldSelectionContainer.querySelectorAll('input[type="checkbox"]')].map(box => box.checked);
        showFieldSelectionInterface();
        fieldSelectionContainer.querySelectorAll('input[type="checkbox"]').forEach((box, i) => {
            if (i < checked.length) box.checked = checked[i];
        });
    } else if (!chartsContainer.hidden && chartFields) {
        generateChartsForFields(chartFields);
    }
});

// Buttons rendered into the result, field selection and chart views
const actions = {
    "show-start": () => show("start"),
    "show-results": () => show("results"),
    "show-field-selection": () => show("fields"),
    "field-selection": showFieldSelectionInterface,
    "select-all": () => selectAllFields(true),
    "select-none": () => selectAllFields(false),
    "generate-selected": generateSelectedCharts,
    "page": (button) => goToPage(Number(button.dataset.page))
};

document.body.addEventListener('click', (event) => {
    const button = event.target.closest("[data-action]");
    if (button && actions[button.dataset.action]) {
        actions[button.dataset.action](button);
    }
});


Edrys.onReady(() => {
    // Only the station stores results, so only it can list them
    loadResultsBtn.hidden = Edrys.role !== "station";

    const stationConfig = Edrys.module.stationConfig || {};
    allowRetake = stationConfig.allowRetake === true;

    let surveyConfig;
    try {
        surveyConfig = readSurveyConfig();
    } catch (error) {
        console.error("Error parsing survey configuration:", error);
        showConfigError("configError", "configErrorBadge", "invalidJson", { error: error.message });
        return;
    }

    if (!surveyConfig) {
        showConfigError("noConfig", "notConfigured", "noConfigMessage");
        return;
    }

    try {
        surveyKey = hashString(JSON.stringify(surveyConfig));
        renderSurvey(surveyConfig);
    } catch (error) {
        console.error("Error rendering survey:", error);
        showConfigError("configError", "configErrorBadge", "renderError", { error: error.message });
        return;
    }

    loadSubmissionState();
    updateStartScreen();
    // An answer that was never confirmed (e.g. the page was closed): send it again
    if (pending) sendPending();
});

Edrys.onMessage(({ from, subject, body }) => {
    if (subject === SUBJECT_STORED) {
        if (body && typeof body.id === "string") confirmStored(body.id);
    } else if (subject === SUBJECT_COMPLETED && Edrys.role === "station") {
        // Only store survey results in a station
        storeResult(from, body);
    }
});

async function storeResult(from, body) {
    // Any peer can send this subject: keep only well-formed results
    if (!isAnswers(body?.data)) {
        console.warn("Ignoring malformed survey result from", from, body);
        return;
    }

    // Each survey module in the room gets every answer: store only those to
    // this survey. Answers without a surveyId (older versions) count as this one.
    if (!surveyKey) return;
    if (body.surveyId !== undefined && body.surveyId !== surveyKey) return;

    const username = from.split('_')[0];
    const stationName = Edrys.liveUser.room;
    const classroomId = Edrys.class_id;
    // A retry resends the same id, so put() keeps one copy. Senders without an id
    // (older module versions) get a new entry per message.
    const hasId = typeof body.id === "string";
    const id = hasId ? `${username}-${body.id}` : `${username}-${stationName}-${Date.now()}`;
    // Who edrys-Lite shows the sender as: a short id or the station's name, after
    // a name they chose, which isn't unique
    const sender = Edrys.liveClass?.users?.[from];

    try {
        await db.results.put({
            id: id,
            timestamp: new Date(),
            data: body.data,
            classroomId: classroomId,
            surveyId: surveyKey,
            sender: sender ? [sender.username, sender.displayName].filter(Boolean).join(' · ') : undefined,
            senderRole: sender ? sender.role : undefined
        });
        if (hasId) Edrys.sendMessage(SUBJECT_STORED, { id: body.id }, from);
    } catch (error) {
        console.error("Error saving survey result:", error);
    }
}
