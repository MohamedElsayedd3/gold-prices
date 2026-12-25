const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// العملات: إصلاح خطأ أسعار العملات
// ---------------------------------------------------------------------------
// السبب القديم: السكريبر كان بيكشط Google Finance بكلاسات CSS ثابتة
// ([data-last-price] و .YMl33 و .fxKbKc). الكلاسات دي جوجل بتغيّرها،
// ومع حظر IPs الـ datacenters (GitHub Actions) الصفحة بترجع غالباً
// صفحة موافقة/حظر من غير سعر، فالكود كان بيقع على الرقم الثابت 50.75
// (سعر الدولار في يناير 2024) من غير أي تحذير، أو بياخد رقم تاني من
// الصفحة (أعلى/أدنى سعر/نسبة تغيير) على إنه السعر. ولأن التطبيق
// بيحسب باقي العملات من سعر الدولار ده، الغلطة كانت بتضرب كل العملات.
//
// الحل: الدولار وكل العملات من API JSON مباشر (من غير Puppeteer)،
// من 3 مصادر مستقلة، وبناخد الوسيط (median) لسعر الدولار/جنيه،
// وبنشتق باقي العملات من نفس اللقطة الزمنية لجدول أسعار واحد
// (EGP لكل عملة = سعر الدولار بالجنيه ÷ سعر العملة مقابل الدولار).
// لو كل المصادر فشلت: بنوقف من غير ما نكتب prices.json، عشان آخر
// سعر سليم يفضل كما هو بدل ما ننشر رقم غلط.
// ---------------------------------------------------------------------------

// نفس قائمة العملات اللي التطبيق بيعرضها (www/index.html -> appData.currencies)
// بدون EGP (سعره 1 بالتعريف)
const CURRENCY_CODES = [
    'USD', 'EUR', 'GBP', 'SAR', 'AED', 'KWD', 'QAR', 'JOD', 'BHD', 'OMR',
    'TRY', 'CAD', 'AUD', 'JPY', 'CNY', 'CHF', 'RUB', 'INR', 'BRL', 'KRW',
    'NZD', 'ZAR', 'MXN', 'SGD', 'MYR', 'PHP', 'THB', 'DZD', 'MAD', 'LYD',
    'TND', 'IQD'
];

// مصادر سعر الدولار مقابل الجنيه - كلها مجانية ومن غير مفاتيح
const USD_EGP_SOURCES = [
    {
        name: 'open.er-api',
        url: 'https://open.er-api.com/v6/latest/USD',
        parse: (j) => j && j.rates && j.rates.EGP
    },
    {
        name: 'exchangerate-api',
        url: 'https://api.exchangerate-api.com/v4/latest/USD',
        parse: (j) => j && j.rates && j.rates.EGP
    },
    {
        name: 'currency-api',
        url: 'https://latest.currency-api.pages.dev/v1/currencies/usd.json',
        parse: (j) => j && j.usd && j.usd.egp
    }
];

// نطاق منطقي لسعر الدولار بالجنيه: بيستبعد الأرقام الزبالة زي
// النسبة المئوية للتغيير (1.5) أو المقلوب (0.019) من أي مصدر غلط
const USD_EGP_MIN = 20;
const USD_EGP_MAX = 120;

async function fetchJson(url, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function fetchCurrencyRates() {
    // 1) جدول الأسعار الكامل مقابل الدولار (لاشتقاق باقي العملات)
    //    بنجرّب المصدرين اللي بيرجعوا جدول كامل بالترتيب
    let table = null;
    let tableSource = null;
    for (const src of USD_EGP_SOURCES.slice(0, 2)) {
        try {
            const json = await fetchJson(src.url);
            const rates = json && json.rates;
            if (rates && Number.isFinite(rates.EGP) && Number.isFinite(rates.EUR)) {
                table = rates;
                tableSource = src.name;
                break;
            }
        } catch (err) {
            console.warn(`Currency table source ${src.name} failed: ${err.message}`);
        }
    }
    if (!table) throw new Error('No currency rates table available from any source');

    // 2) سعر الدولار/جنيه: نسأل كل المصادر وناخد الوسيط
    const results = await Promise.allSettled(
        USD_EGP_SOURCES.map((src) => fetchJson(src.url).then((j) => ({ src, value: src.parse(j) })))
    );
    const usdValues = [];
    results.forEach((r, i) => {
        if (r.status !== 'fulfilled') {
            console.warn(`USD source ${USD_EGP_SOURCES[i].name} failed: ${r.reason.message}`);
            return;
        }
        const v = r.value.value;
        if (Number.isFinite(v) && v >= USD_EGP_MIN && v <= USD_EGP_MAX) {
            usdValues.push(v);
            console.log(`USD/EGP from ${r.value.src.name}: ${v}`);
        } else {
            console.warn(`USD source ${USD_EGP_SOURCES[i].name} returned invalid value: ${v}`);
        }
    });
    if (usdValues.length === 0) throw new Error('No valid USD/EGP rate from any source');

    const usdToEgp = median(usdValues);
    const spread = (Math.max(...usdValues) - Math.min(...usdValues)) / usdToEgp;
    if (spread > 0.02) {
        console.warn(`WARNING: USD sources disagree (spread ${(spread * 100).toFixed(2)}%), using median ${usdToEgp}`);
    }
    console.log(`USD/EGP median (table source: ${tableSource}): ${usdToEgp}`);

    // 3) سعر كل عملة بالجنيه = دولار/جنيه ÷ (عملة/دولار) من نفس اللقطة
    const currencyRates = {};
    for (const code of CURRENCY_CODES) {
        const perUsd = code === 'USD' ? 1 : table[code];
        if (Number.isFinite(perUsd) && perUsd > 0) {
            currencyRates[code] = Math.round((usdToEgp / perUsd) * 1e6) / 1e6;
        } else {
            console.warn(`Currency ${code} missing in rates table, skipped`);
        }
    }
    if (!Number.isFinite(currencyRates.USD)) throw new Error('USD rate missing after conversion');
    return currencyRates;
}

// ---------------------------------------------------------------------------
// الذهب من eDahab (نص الصفحة، مش كلاسات CSS متغيرة)
// ---------------------------------------------------------------------------
async function scrapeGold(page) {
    await page.goto('https://edahabapp.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    try {
        await page.waitForFunction(
            () => document.body && document.body.innerText.includes('عيار'),
            { timeout: 15000 }
        );
    } catch (e) {
        console.warn('eDahab gold table did not appear within 15s, trying to parse anyway');
    }

    return page.evaluate(() => {
        const result = { gold: {}, goldPound: 0, ounceUSD: 0 };
        const text = document.body.innerText || '';
        const lines = text.split('\n');

        const roundTo5 = (num) => Math.round(num / 5) * 5;

        // سحب العيارات من الجدول بالنص مش بالكلاسات
        // ملحوظة: أول نتيجة سليمة بتتكتب بس (الجدول بييجي قبل الحاسبة)
        // عشان أي ذكر للعيار بعد كده في ويدجت تاني ما يبوظش الرقم
        lines.forEach((line, i) => {
            const karatMatch = line.match(/عيار\s*(24|21|18|14)/);
            if (!karatMatch) return;
            const karat = karatMatch[1];
            if (result.gold[karat]) return;
            const chunk = lines.slice(i, i + 3).join(' ');
            const numbers = chunk.match(/\d{1,3}(,\d{3})+/g);
            if (numbers && numbers.length >= 2) {
                const sell = parseFloat(numbers[0].replace(/,/g, ''));
                const buy = parseFloat(numbers[1].replace(/,/g, ''));
                if (sell > 1000 && sell < 20000) {
                    result.gold[karat] = { sell, buy };
                }
            }
        });

        // سحب الجنيه الذهب
        const poundMatch = text.match(/الجنيه الذهب[\s\S]{0,60}?(\d{1,3}(,\d{3})+)/);
        if (poundMatch) {
            const val = parseFloat(poundMatch[1].replace(/,/g, ''));
            if (val > 10000) result.goldPound = val;
        }

        // سحب الأوقية - بيقرا الفاصلة زي 3,642
        const ounceMatch = text.match(/الأوقية[\s\S]{0,80}?(\d{1,3}(,\d{3})+)/);
        if (ounceMatch) {
            const val = parseFloat(ounceMatch[1].replace(/,/g, ''));
            if (val > 1000 && val < 10000) result.ounceUSD = val;
        }

        // لو لسه 0، جرب طريقة تانية من أي سطر فيه كلمة الأوقية
        if (result.ounceUSD === 0) {
            for (let line of lines) {
                if (line.includes('الأوقية')) {
                    const m = line.match(/(\d{1,3}(,\d{3})+)/);
                    if (m) {
                        const v = parseFloat(m[1].replace(/,/g, ''));
                        if (v > 1000 && v < 10000) { result.ounceUSD = v; break; }
                    }
                }
            }
        }

        // حسابات احتياطية في حال نقص عيار
        if (result.gold['21'] && result.gold['21'].sell > 0) {
            const s21 = result.gold['21'].sell;
            const b21 = result.gold['21'].buy;
            if (!result.gold['24']) result.gold['24'] = { sell: s21 * 24/21, buy: b21 * 24/21 };
            if (!result.gold['18']) result.gold['18'] = { sell: s21 * 18/21, buy: b21 * 18/21 };
            if (!result.gold['14']) result.gold['14'] = { sell: s21 * 14/21, buy: b21 * 14/21 };

            if (result.goldPound === 0) result.goldPound = s21 * 8;

            // تقريب الأرقام لأقرب 5
            Object.keys(result.gold).forEach(k => {
                result.gold[k].sell = roundTo5(result.gold[k].sell).toString();
                result.gold[k].buy = roundTo5(result.gold[k].buy).toString();
            });
            result.goldPound = roundTo5(result.goldPound);
        }
        return result;
    });
}

async function scrapePrices() {
    console.log('Scraper: Starting Precision Mode 2026...');
    let browser = null;

    try {
        // 1. أسعار العملات من APIs مباشرة (بدون Google Finance)
        console.log('Fetching Currency Rates from APIs...');
        const currencyRates = await fetchCurrencyRates();
        console.log(`Successfully fetched ${Object.keys(currencyRates).length} currency rates, USD = ${currencyRates.USD}`);

        // 2. أسعار الذهب من eDahab
        console.log('Fetching Gold Prices from eDahab...');
        browser = await puppeteer.launch({
            headless: "new",
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        });
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');

        const data = await scrapeGold(page);
        console.log('Gold Data:', data);

        // تحقق قبل الكتابة: من غير عيار 21 السليم ما ننشرش بيانات ناقصة
        const g21Sell = data.gold['21'] && parseFloat(data.gold['21'].sell);
        if (!Number.isFinite(g21Sell) || g21Sell < 1000 || g21Sell > 20000) {
            throw new Error(`Gold karat 21 not scraped correctly: ${JSON.stringify(data.gold)}`);
        }
        if (data.ounceUSD === 0) {
            console.warn('WARNING: Gold ounce (الأوقية) not found on eDahab page');
        }

        // تنسيق الأوقية
        const finalOunce = data.ounceUSD > 0 ? `${data.ounceUSD} $` : "0 $";

        // 3. حفظ البيانات في الملف (بعد نجاح كل المصادر)
        const finalData = {
            gold: data.gold,
            goldPound: { price: data.goldPound },
            goldOunce: { price: finalOunce },
            currencyRates: currencyRates,
            lastUpdate: new Date().toISOString()
        };

        fs.writeFileSync(path.join(__dirname, 'prices.json'), JSON.stringify(finalData, null, 4));
        console.log('Update Success: prices.json is ready.');

    } catch (err) {
        console.error('Critical Scraper Error:', err);
        // exitCode بدل exit(1) عشان الـ finally يقفل المتصفح الأول،
        // وprices.json ما بيتمسش لو حصل فشل في أي مصدر
        process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
    }
}

scrapePrices();
