const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

async function scrapePrices() {
    console.log('Scraper: Starting Precision Mode 2026...');
    const browser = await puppeteer.launch({ 
        headless: "new",
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    
    // إيهام جوجل أننا متصفح حقيقي
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');
    
    const currencyRates = {};

    try {
        // 1. سحب سعر الدولار من جوجل
        console.log('Fetching USD Rate from Google...');
        await page.goto('https://www.google.com/finance/quote/USD-EGP', { waitUntil: 'networkidle2', timeout: 30000 });
        
        const usdRate = await page.evaluate(() => {
            const el = document.querySelector('[data-last-price]');
            if (el && parseFloat(el.getAttribute('data-last-price')) > 10) {
                return parseFloat(el.getAttribute('data-last-price'));
            }

            const priceSelectors = ['.YMl33', '.fxKbKc', '[data-price]'];
            for (let selector of priceSelectors) {
                const element = document.querySelector(selector);
                if (element) {
                    const val = parseFloat(element.innerText.replace(/[^0-9.]/g, ''));
                    if (val > 10) return val;
                }
            }

            const allElements = Array.from(document.querySelectorAll('div, span, b'));
            const egpElement = allElements.find(e => e.innerText.includes('EGP') && /\d+\.\d+/.test(e.innerText));
            if (egpElement) {
                const match = egpElement.innerText.match(/\d+\.\d+/);
                return match ? parseFloat(match[0]) : 50.75;
            }

            return 50.75; 
        });

        currencyRates['USD'] = usdRate;
        console.log(`Successfully fetched USD: ${usdRate}`);

        // 2. سحب أسعار الذهب من eDahab
        console.log('Fetching Gold Prices from eDahab...');
        await page.goto('https://edahabapp.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await new Promise(r => setTimeout(r, 4000)); // استنى الجدول يحمل
        
        const data = await page.evaluate(() => {
            const result = { gold: {}, goldPound: 0, ounceUSD: 0 };
            const text = document.body.innerText || '';
            const lines = text.split('\n');

            const roundTo5 = (num) => Math.round(num / 5) * 5;

            // سحب العيارات من الجدول بالنص مش بالكلاسات
            lines.forEach((line, i) => {
                const karatMatch = line.match(/عيار\s*(24|21|18|14)/);
                if (karatMatch) {
                    const karat = karatMatch[1];
                    const chunk = lines.slice(i, i + 3).join(' ');
                    const numbers = chunk.match(/\d{1,3}(,\d{3})+/g);
                    if (numbers && numbers.length >= 2) {
                        const sell = parseFloat(numbers[0].replace(/,/g, ''));
                        const buy = parseFloat(numbers[1].replace(/,/g, ''));
                        if (sell > 1000 && sell < 20000) {
                            result.gold[karat] = { sell, buy };
                        }
                    }
                }
            });

            // سحب الجنيه الذهب
            const poundMatch = text.match(/الجنيه الذهب[\s\S]{0,60}?(\d{1,3}(,\d{3})+)/);
            if (poundMatch) {
                const val = parseFloat(poundMatch[1].replace(/,/g, ''));
                if (val > 10000) result.goldPound = val;
            }

            // سحب الأوقية - اتصلح عشان يقرا الفاصلة زي 3,642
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

        console.log('Gold Data:', data);

        // تنسيق الأوقية
        const finalOunce = data.ounceUSD > 0 ? `${data.ounceUSD} $` : "0 $";

        // 3. حفظ البيانات في الملف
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
        process.exit(1);
    } finally { 
        await browser.close(); 
    }
}

scrapePrices();