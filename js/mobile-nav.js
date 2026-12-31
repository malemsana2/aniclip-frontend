/**
 * AniClips - Mobile Bottom Navigation Bar
 * Floating glassmorphic bar (mobile only) that smoothly reveals when scrolling down.
 * Links: Home | Boards | History | Blogs
 */
(function () {
    'use strict';

    if (document.getElementById('ac-mobile-bottom-nav')) return;

    function injectStyles() {
        if (document.getElementById('ac-mobile-nav-styles')) return;
        const style = document.createElement('style');
        style.id = 'ac-mobile-nav-styles';
        style.textContent = `
            #ac-mobile-bottom-nav {
                position: fixed;
                left: 12px;
                right: 12px;
                bottom: max(12px, env(safe-area-inset-bottom));
                z-index: 35;
                display: grid;
                grid-template-columns: repeat(4, 1fr);
                gap: 4px;
                padding: 6px;
                border-radius: 18px;
                background: rgba(11, 17, 32, 0.88);
                border: 1px solid rgba(255, 255, 255, 0.10);
                backdrop-filter: blur(18px);
                -webkit-backdrop-filter: blur(18px);
                box-shadow: 0 12px 36px -8px rgba(0, 0, 0, 0.75), 0 0 0 1px rgba(15, 23, 42, 0.5);
                transform: translateY(calc(100% + 28px));
                opacity: 0;
                pointer-events: none;
                transition: transform 0.28s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease;
            }
            #ac-mobile-bottom-nav.is-visible {
                transform: translateY(0);
                opacity: 1;
                pointer-events: auto;
            }
            @media (min-width: 768px) {
                #ac-mobile-bottom-nav {
                    display: none !important;
                }
            }
            #ac-mobile-bottom-nav a {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 2px;
                padding: 7px 4px;
                border-radius: 13px;
                text-decoration: none;
                color: #94a3b8;
                font-size: 10px;
                font-weight: 700;
                letter-spacing: 0.02em;
                transition: color 0.18s ease, background-color 0.18s ease, transform 0.15s ease;
                -webkit-tap-highlight-color: transparent;
            }
            #ac-mobile-bottom-nav a:active {
                transform: scale(0.94);
            }
            #ac-mobile-bottom-nav a .material-symbols-rounded {
                font-size: 21px;
                line-height: 1;
            }
            #ac-mobile-bottom-nav a.is-active {
                color: #60a5fa;
                background: rgba(59, 130, 246, 0.14);
            }
            #ac-mobile-bottom-nav a.is-active .material-symbols-rounded {
                font-variation-settings: 'FILL' 1;
            }
        `;
        document.head.appendChild(style);
    }

    function detectActiveKey() {
        const path = (window.location.pathname || '').toLowerCase();
        const hash = (window.location.hash || '').toLowerCase();
        if (path.includes('my-clipboard')) {
            return hash === '#history' ? 'history' : 'boards';
        }
        if (path.includes('blog')) {
            return 'blogs';
        }
        if (path === '/' || path.endsWith('/index.html') || path.endsWith('/index') || path === '') {
            return 'home';
        }
        return '';
    }

    function updateActiveLinks(nav) {
        const active = detectActiveKey();
        nav.querySelectorAll('a[data-nav-key]').forEach(a => {
            a.classList.toggle('is-active', a.getAttribute('data-nav-key') === active);
        });
    }

    function mountNav() {
        if (document.getElementById('ac-mobile-bottom-nav')) return;
        injectStyles();

        const nav = document.createElement('nav');
        nav.id = 'ac-mobile-bottom-nav';
        nav.setAttribute('aria-label', 'Mobile navigation');
        nav.innerHTML = `
            <a href="/" data-nav-key="home">
                <span class="material-symbols-rounded">home</span>
                <span>Home</span>
            </a>
            <a href="/my-clipboard.html#boards" data-nav-key="boards">
                <span class="material-symbols-rounded">bookmark</span>
                <span>Boards</span>
            </a>
            <a href="/my-clipboard.html#history" data-nav-key="history">
                <span class="material-symbols-rounded">history</span>
                <span>History</span>
            </a>
            <a href="/blogs.html" data-nav-key="blogs">
                <span class="material-symbols-rounded">edit_note</span>
                <span>Blogs</span>
            </a>
        `;

        document.body.appendChild(nav);
        updateActiveLinks(nav);

        // If already on my-clipboard.html, switch tabs instantly without reloading
        nav.querySelectorAll('a[data-nav-key="boards"], a[data-nav-key="history"]').forEach(link => {
            link.addEventListener('click', (e) => {
                const path = (window.location.pathname || '').toLowerCase();
                if (path.includes('my-clipboard') && typeof window.switchTab === 'function') {
                    e.preventDefault();
                    const key = link.getAttribute('data-nav-key');
                    window.location.hash = key;
                    window.switchTab(key);
                    if (key === 'boards' && typeof window.backToBoards === 'function') {
                        window.backToBoards();
                    }
                    updateActiveLinks(nav);
                }
            });
        });

        window.addEventListener('hashchange', () => updateActiveLinks(nav));

        // Smart scroll listener: reveal when scrolling down past threshold,
        // OR auto-show whenever the page isn't tall enough to scroll.
        let lastY = window.scrollY || 0;
        let ticking = false;
        const SHOW_THRESHOLD = 60;

        function isPageScrollable() {
            return document.documentElement.scrollHeight > (window.innerHeight + SHOW_THRESHOLD);
        }

        function updateVisibilityByScrollable() {
            if (!isPageScrollable()) {
                nav.classList.add('is-visible');
            } else if ((window.scrollY || 0) <= SHOW_THRESHOLD) {
                nav.classList.remove('is-visible');
            }
        }

        function onScroll() {
            const currentY = window.scrollY || 0;
            const delta = currentY - lastY;

            if (!isPageScrollable()) {
                nav.classList.add('is-visible');
            } else if (currentY <= SHOW_THRESHOLD) {
                nav.classList.remove('is-visible');
            } else if (delta > 6) {
                nav.classList.add('is-visible');
            } else if (delta < -14) {
                nav.classList.remove('is-visible');
            }

            lastY = currentY;
            ticking = false;
        }

        window.addEventListener('scroll', () => {
            if (!ticking) {
                window.requestAnimationFrame(onScroll);
                ticking = true;
            }
        }, { passive: true });

        window.addEventListener('resize', updateVisibilityByScrollable);
        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(updateVisibilityByScrollable);
            ro.observe(document.body);
        }
        updateVisibilityByScrollable();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', mountNav);
    } else {
        mountNav();
    }
})();
