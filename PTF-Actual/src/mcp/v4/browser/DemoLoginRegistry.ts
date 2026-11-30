import type { PlaywrightSession } from './PlaywrightSession';

export interface DemoAppEntry {
    baseUrl: string;
    loginUrl: string;
    username: string;
    password: string;
    usernameSelector: string;
    passwordSelector: string;
    submitSelector: string;
    dashboardUrl: string;
}

export const DEMO_APPS: Record<string, DemoAppEntry> = {
    orangehrm: {
        baseUrl: 'https://opensource-demo.orangehrmlive.com',
        loginUrl: 'https://opensource-demo.orangehrmlive.com/web/index.php/auth/login',
        username: 'Admin',
        password: 'admin123',
        usernameSelector: 'input[name="username"]',
        passwordSelector: 'input[name="password"]',
        submitSelector: 'button[type="submit"]',
        dashboardUrl: 'https://opensource-demo.orangehrmlive.com/web/index.php/dashboard/index',
    },
    saucedemo: {
        baseUrl: 'https://www.saucedemo.com',
        loginUrl: 'https://www.saucedemo.com',
        username: 'standard_user',
        password: 'secret_sauce',
        usernameSelector: '#user-name',
        passwordSelector: '#password',
        submitSelector: '#login-button',
        dashboardUrl: 'https://www.saucedemo.com/inventory.html',
    },
};

export function isKnownDemo(projectName: string): boolean {
    return projectName.toLowerCase() in DEMO_APPS;
}

export async function loginIfKnownDemo(
    projectName: string,
    sess: PlaywrightSession,
    override?: { username: string; password: string },
): Promise<{ attempted: boolean; success: boolean }> {
    const demo = DEMO_APPS[projectName.toLowerCase()];
    if (!demo) return { attempted: false, success: false };
    const page = sess.getPage();
    const creds = override ?? { username: demo.username, password: demo.password };
    try {
        await sess.navigate(demo.loginUrl);
        await page.fill(demo.usernameSelector, creds.username);
        await page.fill(demo.passwordSelector, creds.password);
        await page.click(demo.submitSelector);
        await page.waitForURL((url) => !url.pathname.includes('/auth/login'), { timeout: 10_000 });
        return { attempted: true, success: true };
    } catch {
        return { attempted: true, success: false };
    }
}
