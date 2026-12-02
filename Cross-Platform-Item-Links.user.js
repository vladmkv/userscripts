// ==UserScript==
// @name         Cross-Platform Item Links
// @namespace    http://tampermonkey.net
// @version      1.15
// @description  Open the same auction, Mercari or Flea Market item on another proxy platform; Buyee links next to Google results for Yahoo! Auctions, Mercari and PayPay Flea Market items.
// @icon         https://buyee.jp/favicon.ico
// @updateURL    https://raw.githubusercontent.com/vladmkv/userscripts/main/Cross-Platform-Item-Links.user.js
// @downloadURL  https://raw.githubusercontent.com/vladmkv/userscripts/main/Cross-Platform-Item-Links.user.js
// @match        https://*.buyee.jp/item/jdirectitems/auction/*
// @match        https://*.buyee.jp/mercari/item/*
// @match        https://*.buyee.jp/paypayfleamarket/item/*
// @match        https://zenmarket.jp/auction.aspx*
// @match        https://zenmarket.jp/product.aspx*
// @match        https://neokyo.com/en/product/yahoo/*
// @match        https://neokyo.com/en/product/mercari/*
// @match        https://neokyo.com/en/product/yahooFleaMarket/*
// @match        https://www.google.com/search*
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(function() {
    'use strict';

    const PANEL_ID = 'cross-platform-item-links';
    const PANEL_SIDE_KEY = 'item_links_panel_side';
    const MARKETS = { yahoo: 'JDirectItems Auction', mercari: 'Mercari', flea: 'JDirectItems Flea Market' };
    const PROXY_SITES = ['Buyee', 'ZenMarket', 'Neokyo'];
    const FAVICONS = {
        Buyee: 'https://buyee.jp/favicon.ico',
        ZenMarket: 'https://zenmarket.jp/favicon.ico',
        Neokyo: 'https://neokyo.com/favicon.ico'
    };

    function appendSiteLabel(control, site) {
        const iconSource = FAVICONS[site];
        const icon = document.createElement(iconSource ? 'img' : 'span');
        icon.className = 'favicon';
        if (iconSource) {
            icon.src = iconSource;
            icon.alt = '';
            icon.width = 18;
            icon.height = 18;
        } else {
            icon.textContent = site[0];
            icon.title = `${site} favicon unavailable`;
        }
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = site;
        control.append(icon, label);
    }

    function identifyItem(href) {
        let url;
        try {
            url = new URL(href);
        } catch {
            return null;
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        let site;
        let marketplace;
        let id;
        if (url.hostname === 'buyee.jp' || url.hostname.endsWith('.buyee.jp')) {
            const match = url.pathname.match(/^\/(item\/jdirectitems\/auction|mercari\/item|paypayfleamarket\/item)\/([a-zA-Z0-9_-]+)\/?$/);
            if (!match) return null;
            site = 'Buyee';
            marketplace = { 'item/jdirectitems/auction': 'yahoo', 'mercari/item': 'mercari', 'paypayfleamarket/item': 'flea' }[match[1]];
            id = match[2];
        } else if (url.hostname === 'zenmarket.jp') {
            site = 'ZenMarket';
            const pathname = url.pathname.toLowerCase();
            if (pathname === '/auction.aspx') {
                marketplace = 'yahoo';
            } else if (pathname === '/product.aspx') {
                const shop = (url.searchParams.get('shop') || '').toLowerCase();
                if (shop === 'mercari') marketplace = 'mercari';
                else if (shop === 'yahoofleamarket') marketplace = 'flea';
                else return null;
            } else return null;
            id = url.searchParams.get('itemCode');
        } else if (url.hostname === 'neokyo.com') {
            const match = url.pathname.match(/^\/en\/product\/(yahoo|mercari|yahooFleaMarket)\/([a-zA-Z0-9_-]+)\/?$/i);
            if (!match) return null;
            site = 'Neokyo';
            marketplace = { yahoo: 'yahoo', mercari: 'mercari', yahoofleamarket: 'flea' }[match[1].toLowerCase()];
            id = match[2];
        } else if (/^(?:page\d*\.)?auctions\.yahoo\.co\.jp$/.test(url.hostname)) {
            id = url.pathname.match(/^\/jp\/auction\/([a-zA-Z0-9_-]+)\/?$/)?.[1];
            site = 'Yahoo! Auctions';
            marketplace = 'yahoo';
        } else if (url.hostname === 'jp.mercari.com' || url.hostname === 'item.mercari.com') {
            const pattern = url.hostname === 'jp.mercari.com' ? /^\/(?:item|shops\/product)\/([a-zA-Z0-9_-]+)\/?$/ : /^\/jp\/([a-zA-Z0-9_-]+)\/?$/;
            id = url.pathname.match(pattern)?.[1];
            site = 'Mercari';
            marketplace = 'mercari';
        } else if (url.hostname === 'paypayfleamarket.yahoo.co.jp') {
            id = url.pathname.match(/^\/item\/([a-zA-Z0-9_-]+)\/?$/)?.[1];
            site = 'PayPay Flea Market';
            marketplace = 'flea';
        } else if (url.hostname === 'www.google.com' && url.pathname === '/url') {
            const target = url.searchParams.get('q') || url.searchParams.get('url');
            return target ? identifyItem(target) : null;
        } else return null;
        if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
        return { site, marketplace, id, source: !PROXY_SITES.includes(site) };
    }

    function destinationLinks(item) {
        const id = encodeURIComponent(item.id);
        const buyeePath = { yahoo: 'item/jdirectitems/auction', mercari: 'mercari/item', flea: 'paypayfleamarket/item' }[item.marketplace];
        const neokyoPath = { yahoo: 'yahoo', mercari: 'mercari', flea: 'yahooFleaMarket' }[item.marketplace];
        const zenmarket = item.marketplace === 'yahoo' ? `https://zenmarket.jp/auction.aspx?itemCode=${id}`
            : item.marketplace === 'mercari' ? `https://zenmarket.jp/product.aspx?shop=mercari&itemCode=${id}`
                : `https://zenmarket.jp/product.aspx?shop=yahooFleaMarket&itemCode=${id}`;
        return [
            { site: 'Buyee', href: `https://buyee.jp/${buyeePath}/${id}` },
            { site: 'ZenMarket', href: zenmarket },
            { site: 'Neokyo', href: `https://neokyo.com/en/product/${neokyoPath}/${id}` }
        ];
    }

    function applyPanelSide(host, move) {
        const side = GM_getValue(PANEL_SIDE_KEY, 'left') === 'right' ? 'right' : 'left';
        host.style.left = side === 'left' ? '12px' : '';
        host.style.right = side === 'right' ? '12px' : '';
        move.textContent = side === 'left' ? 'Move panel right' : 'Move panel left';
    }

    function parseClosingTime(text) {
        const match = text.trim().match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
        if (!match) return null;
        const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
        const month = months.indexOf(match[2].toLowerCase());
        const day = Number(match[1]);
        const year = Number(match[3]);
        const hour = Number(match[4]);
        const minute = Number(match[5]);
        const second = Number(match[6]);
        if (month < 0 || year < 100 || hour > 23 || minute > 59 || second > 59) return null;
        const wallTime = new Date(Date.UTC(year, month, day, hour, minute, second));
        if (wallTime.getUTCMonth() !== month || wallTime.getUTCDate() !== day) return null;
        return wallTime.getTime() - 9 * 60 * 60 * 1000;
    }

    function formatTimeRemaining(closingTime, now) {
        const secondsRemaining = Math.ceil((closingTime - now) / 1000);
        if (secondsRemaining <= 0) return 'Closing time reached';
        const days = Math.floor(secondsRemaining / 86400);
        const hours = Math.floor(secondsRemaining % 86400 / 3600);
        const minutes = Math.floor(secondsRemaining % 3600 / 60);
        const seconds = secondsRemaining % 60;
        const clock = [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':');
        return `Time left: ${days ? `${days}d ` : ''}${clock}`;
    }

    function readAuctionDetails(page) {
        const row = Array.from(page.querySelectorAll('.itemDetail__list')).find(element =>
            element.querySelector('.itemDetail__listName')?.textContent.trim() === 'Closing Time (JST)');
        const closingTime = parseClosingTime(row?.querySelector('.itemDetail__listValue')?.textContent || '');
        const priceBlock = Array.from(page.querySelectorAll('dl.current_price')).find(element =>
            element.querySelector('dt')?.textContent.trim() === 'Current Price');
        const priceText = priceBlock?.querySelector('.price')?.textContent || '';
        const price = priceText.match(/^\s*([\d,]+)\s+YEN\b/i);
        return { closingTime, price: price ? `${price[1]} YEN` : null };
    }

    function auctionPollDelay(remaining) {
        const period = remaining > 300000 ? 60000 : remaining > 120000 ? 30000 : 15000;
        return period * (0.5 + Math.random() * 0.5);
    }

    function startClosingCountdown(panel) {
        const closing = document.createElement('p');
        const countdown = document.createElement('p');
        const price = document.createElement('p');
        const status = document.createElement('p');
        const nextCheck = document.createElement('p');
        nextCheck.className = 'countdown';
        closing.hidden = true;
        countdown.hidden = true;
        price.hidden = true;
        countdown.className = 'countdown';
        const formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/Helsinki', day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short'
        });
        const checkedFormatter = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/Helsinki', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
        });
        let details = { closingTime: null, price: null };
        let remoteLoaded = false;
        let started = false;
        let failures = 0;
        let lastChecked = null;
        let nextCheckAt = null;
        let checking = false;
        let stopped = false;
        let checkTimer = null;
        let countdownInterval = null;
        let titleTimer = null;
        let titleLevel = '';
        let titleShown = false;
        const baseTitle = document.title;
        panel.append(closing, countdown, price, status, nextCheck);

        function alertLevel() {
            if (stopped || details.closingTime === null) return '';
            const remaining = details.closingTime - Date.now();
            if (remaining <= 0 || remaining > 900000) return '';
            return remaining <= 300000 ? 'red' : 'orange';
        }

        function blinkTitle() {
            titleTimer = null;
            titleLevel = alertLevel();
            if (!titleLevel) {
                document.title = baseTitle;
                titleShown = false;
                return;
            }
            titleShown = !titleShown;
            const marker = titleLevel === 'red' ? '\u{1F534}' : '\u{1F7E0}';
            document.title = titleShown ? `${marker} ${baseTitle}` : baseTitle;
            const remaining = Math.max(0, details.closingTime - Date.now());
            const delay = titleLevel === 'orange' ? 1000 : Math.round(200 + 800 * Math.min(1, remaining / 300000));
            titleTimer = setTimeout(blinkTitle, delay);
        }

        function updateTitleAlert() {
            if (alertLevel() === titleLevel) return;
            clearTimeout(titleTimer);
            titleShown = false;
            blinkTitle();
        }

        function updateNextCheck() {
            if (checking) nextCheck.textContent = 'Checking now...';
            else if (stopped) nextCheck.textContent = 'Next check: stopped';
            else if (nextCheckAt === null) nextCheck.textContent = 'Next check: waiting for closing time';
            else {
                const remaining = Math.max(0, Math.ceil((nextCheckAt - Date.now()) / 1000));
                const days = Math.floor(remaining / 86400);
                const hours = Math.floor(remaining % 86400 / 3600);
                const parts = [Math.floor(remaining % 3600 / 60), remaining % 60];
                if (days || hours) parts.unshift(hours);
                if (days) parts.unshift(days);
                nextCheck.textContent = `Next check: ${parts.map(value => String(value).padStart(2, '0')).join(':')}`;
            }
        }

        function stopChecks() {
            stopped = true;
            nextCheckAt = null;
            clearTimeout(checkTimer);
            clearInterval(countdownInterval);
            clearTimeout(titleTimer);
            document.title = baseTitle;
            status.textContent = 'Checks stopped: closing time passed.';
            updateNextCheck();
        }

        function scheduleCheck(delay) {
            if (stopped) return;
            const remaining = details.closingTime - Date.now();
            delay = Math.max(delay, remaining - 600000);
            if (remaining > 0 && failures === 0) delay = Math.min(delay, remaining);
            nextCheckAt = Date.now() + delay;
            updateNextCheck();
            clearTimeout(checkTimer);
            checkTimer = setTimeout(checkAuction, delay);
        }

        async function checkAuction() {
            checkTimer = null;
            if (stopped || checking) return;
            if (details.closingTime - Date.now() > 600000) {
                scheduleCheck(0);
                return;
            }
            checking = true;
            nextCheckAt = null;
            updateNextCheck();
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 20000);
            let retryAfter = 0;
            const finalCheck = details.closingTime <= Date.now();
            let reloadAfterCheck = false;
            try {
                const response = await fetch(location.href, {
                    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal
                });
                if (!response.ok) {
                    const header = response.headers.get('Retry-After');
                    const seconds = Number(header);
                    retryAfter = header ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now()) : 0;
                    throw new Error(`HTTP ${response.status}`);
                }
                const page = new DOMParser().parseFromString(await response.text(), 'text/html');
                if (/just a moment|verify you are human|access denied|sign in|log in/i.test(page.title)) {
                    throw new Error('Security challenge or login page returned');
                }
                const next = readAuctionDetails(page);
                if (next.closingTime === null) throw new Error('Closing Time (JST) missing or invalid in response');
                if (next.price === null) throw new Error('Current price missing or invalid in response');
                reloadAfterCheck = finalCheck && next.closingTime <= Date.now();
                details = next;
                remoteLoaded = true;
                failures = 0;
                lastChecked = Date.now();
                status.textContent = `Checked: ${checkedFormatter.format(lastChecked)}`;
                updateClosingCountdown();
            } catch (error) {
                failures++;
                const checked = lastChecked === null ? 'not yet checked' : `last checked ${checkedFormatter.format(lastChecked)}`;
                const reason = error?.name === 'AbortError' ? 'Request timed out after 20 seconds'
                    : `${error?.name || 'Error'}: ${error?.message || String(error)}`;
                status.textContent = `Check failed (${reason.slice(0, 200)}); ${checked}. Retrying.`;
            } finally {
                checking = false;
                clearTimeout(timeout);
            }
            if (reloadAfterCheck) {
                stopChecks();
                location.reload();
                return;
            }
            const delay = failures ? Math.max(
                Math.min(300000, 30000 * 2 ** Math.min(failures - 1, 4)) * (1 + Math.random() * 0.5),
                Number.isFinite(retryAfter) ? retryAfter : 0
            ) : details.closingTime <= Date.now() ? 0 : auctionPollDelay(details.closingTime - Date.now());
            scheduleCheck(delay);
        }

        function updateClosingCountdown() {
            if (stopped) return;
            updateNextCheck();
            if (!remoteLoaded) details = readAuctionDetails(document);
            const { closingTime } = details;
            closing.hidden = closingTime === null;
            countdown.hidden = closingTime === null;
            price.hidden = details.price === null;
            if (details.price !== null) price.textContent = `Current price: ${details.price}`;
            updateTitleAlert();
            if (closingTime === null) return;
            closing.textContent = `Closes: ${formatter.format(closingTime)}`;
            countdown.textContent = formatTimeRemaining(closingTime, Date.now());
            if (!started) {
                started = true;
                if (closingTime <= Date.now()) {
                    stopChecks();
                    return;
                }
                status.textContent = 'Not yet checked; showing loaded page.';
                scheduleCheck(auctionPollDelay(closingTime - Date.now()));
            }
        }
        countdownInterval = setInterval(updateClosingCountdown, 1000);
        updateClosingCountdown();
    }

    // Google results that point to a Japanese marketplace (not reachable from here) get a Buyee link at the end of
    // the result's title, where Google's own layout leaves room; results loaded later are picked up by the interval.
    function addGoogleButtons(done) {
        const anchors = [...document.querySelectorAll('a[href]')]
            .sort((first, second) => Boolean(second.querySelector('h3')) - Boolean(first.querySelector('h3')));
        for (const anchor of anchors) {
            const item = identifyItem(anchor.href);
            const key = item && `${item.marketplace}/${item.id}`;
            if (!item?.source || done.has(key)) continue;
            done.add(key);
            const button = document.createElement('a');
            button.href = destinationLinks(item).find(link => link.site === 'Buyee').href;
            button.setAttribute('data-action', 'open-on-buyee');
            button.title = `Open ${item.site} item ${item.id} on Buyee`;
            button.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin-left:8px;padding:1px 6px;vertical-align:middle;'
                + 'border:1px solid #777;border-radius:3px;background:#f5f5f5;color:#202020;font:12px/1.4 Verdana,sans-serif;text-decoration:none;';
            button.addEventListener('click', event => event.stopPropagation());
            appendSiteLabel(button, 'Buyee');
            const title = anchor.querySelector('h3');
            if (title) title.append(button);
            else anchor.after(button);
        }
    }

    function isGoogleSearch(href) {
        try {
            const url = new URL(href);
            return url.hostname === 'www.google.com' && url.pathname === '/search';
        } catch {
            return false;
        }
    }

    function renderPanel(href = location.href) {
        if (isGoogleSearch(href)) {
            const done = new Set();
            addGoogleButtons(done);
            setInterval(() => addGoogleButtons(done), 1500);
            return;
        }
        const item = identifyItem(href);
        if (!item || document.getElementById(PANEL_ID)) return;
        const host = document.createElement('div');
        host.id = PANEL_ID;
        host.style.cssText = 'position:fixed;bottom:12px;z-index:2147483646;max-width:calc(100vw - 24px);';
        const root = host.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        style.textContent = `
            :host { color-scheme: light; }
            nav { box-sizing: border-box; max-width: 320px; padding: 10px; border: 1px solid #777; border-radius: 4px; background: #fff; color: #202020; box-shadow: 0 2px 8px #0003; font: 13px/1.4 Verdana, sans-serif; letter-spacing: 0; }
            p { margin: 0 0 8px; overflow-wrap: anywhere; }
            .countdown { font-variant-numeric: tabular-nums; min-height: 19px; }
            .links { display: flex; flex-direction: column; gap: 6px; }
            a, button { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; min-height: 34px; padding: 6px 9px; border: 1px solid #777; border-radius: 3px; background: #f5f5f5; color: #202020; font: inherit; text-align: left; text-decoration: none; }
            .favicon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 18px; width: 18px; height: 18px; object-fit: contain; font-weight: bold; }
            a:hover { background: #e5f3e8; }
            a:focus-visible, button:focus-visible { outline: 2px solid #14652c; outline-offset: 2px; }
            a[aria-current] { border-color: #14652c; }
            button:disabled { color: #666; background: #eee; cursor: not-allowed; }
            .move { justify-content: center; margin-top: 6px; cursor: pointer; }
            .move:hover { background: #e5f3e8; }
        `;
        const nav = document.createElement('nav');
        nav.setAttribute('aria-label', 'Open item on another platform');
        const label = document.createElement('p');
        label.textContent = `${MARKETS[item.marketplace]}: ${item.id}`;
        const links = document.createElement('div');
        links.className = 'links';
        for (const destination of destinationLinks(item)) {
            if (!destination.href) {
                const disabled = document.createElement('button');
                disabled.type = 'button';
                appendSiteLabel(disabled, destination.site);
                disabled.disabled = true;
                disabled.title = 'ZenMarket Flea Market URL is not yet confirmed';
                links.append(disabled);
                continue;
            }
            const anchor = document.createElement('a');
            appendSiteLabel(anchor, destination.site);
            anchor.href = destination.href;
            anchor.target = '_blank';
            anchor.rel = 'noopener noreferrer';
            anchor.title = `Open this item on ${destination.site} in a new tab`;
            if (destination.site === item.site) anchor.setAttribute('aria-current', 'page');
            links.append(anchor);
        }
        const move = document.createElement('button');
        move.type = 'button';
        move.className = 'move';
        move.setAttribute('data-action', 'move-panel');
        move.addEventListener('click', () => {
            GM_setValue(PANEL_SIDE_KEY, GM_getValue(PANEL_SIDE_KEY, 'left') === 'right' ? 'left' : 'right');
            applyPanelSide(host, move);
        });
        applyPanelSide(host, move);
        if (item.site === 'Buyee') startClosingCountdown(nav);
        nav.append(label, links, move);
        root.append(style, nav);
        document.body.append(host);
    }

    renderPanel();
})();