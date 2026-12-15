import type {Page} from '@playwright/test';
import {expect, test} from '@wordpress/e2e-test-utils-playwright';
import {fillLegacyDonorDetails} from '@givewp/e2e-utils/donation-form';
import {wp, wpEvalStdin} from '@givewp/e2e-utils/wp-cli';

/**
 * Pays through Paystack's test mode with the Paystack add-on, on v3 forms and on the Legacy v2
 * template.
 *
 * The account comes from `GIVE_E2E_PAYSTACK_PUBLIC_KEY` and `GIVE_E2E_PAYSTACK_SECRET_KEY`: GitHub
 * environment secrets in CI, 1Password or a local env file otherwise. They never go on a command
 * line, into a log line, a file or a screen a test records. The site gets them over WP-CLI's STDIN,
 * and nothing here opens the Paystack settings screen.
 */

export const PAYSTACK = 'paystack';

export const SANDBOX_MISSING = 'Paystack test credentials are not set (GIVE_E2E_PAYSTACK_PUBLIC_KEY, GIVE_E2E_PAYSTACK_SECRET_KEY)';

export const hasPaystackSandbox = Boolean(process.env.GIVE_E2E_PAYSTACK_PUBLIC_KEY && process.env.GIVE_E2E_PAYSTACK_SECRET_KEY);

export const RECURRING_MISSING = 'The Recurring add-on is not active';

/*
 * Paystack charges only in the currencies its account is set up for. The QA account is a Ghana
 * account, which the old QA site paid in cedis, so the site's currency is switched to GHS while
 * these specs run.
 */
export const CURRENCY = 'GHS';

// The site option holding the settings usePaystackKeys() replaced, until the restore puts them back.
const BACKUP_OPTION = 'givewp_e2e_paystack_backup';

/*
 * The Give settings usePaystackKeys() changes, and the time of the last webhook, which the listener
 * stamps on every event the webhook tests deliver and the settings screen shows.
 */
const SETTINGS = [
    'paystack_test_public_key',
    'paystack_test_secret_key',
    'gateways',
    'gateways_v3',
    'test_mode',
    'currency',
    'givewp_paystack_last_webhook_received_timestamp',
];

export type Donor = {firstName: string; lastName: string; email: string};

/**
 * The test account from the environment. Fails naming a variable that is unset, and refuses anything
 * but test-mode keys, so a live account can never be used by mistake.
 */
function sandboxAccount(): {publicKey: string; secretKey: string} {
    const publicKey = process.env.GIVE_E2E_PAYSTACK_PUBLIC_KEY ?? '';
    const secretKey = process.env.GIVE_E2E_PAYSTACK_SECRET_KEY ?? '';

    for (const [name, value, prefix] of [
        ['GIVE_E2E_PAYSTACK_PUBLIC_KEY', publicKey, 'pk_test_'],
        ['GIVE_E2E_PAYSTACK_SECRET_KEY', secretKey, 'sk_test_'],
    ] as const) {
        if (!value) {
            throw new Error(`${name} is not set.`);
        }

        if (!value.startsWith(prefix)) {
            throw new Error(`${name} is not a Paystack test key. Only ${prefix} keys may be used here.`);
        }
    }

    return {publicKey, secretKey};
}

// A PHP single-quoted string literal, in which only the backslash and the quote need escaping.
function phpString(value: string): string {
    return `'${value.replace(/[\\']/g, '\\$&')}'`;
}

/**
 * Saves these test keys where the add-on reads them, enables Paystack for v2 and v3 forms, puts the
 * site in test mode and its currency in cedis. Returns a function that puts back the settings it
 * changed.
 *
 * The settings it replaces are kept in a site option rather than in Node, so a developer's own
 * Paystack account never crosses to the test runner and the restore needs no secret on its command
 * line. A backup left by an earlier run that never restored is kept, because it holds the site's real
 * settings and the current ones are this helper's.
 */
export function usePaystackKeys(publicKey: string, secretKey: string): () => void {
    wpEvalStdin(
        `<?php
        try {
            $settings = (array) get_option('give_settings', []);

            if (false === get_option('${BACKUP_OPTION}')) {
                $backup = [];
                foreach ([${SETTINGS.map(phpString).join(', ')}] as $name) {
                    $backup[$name] = array_key_exists($name, $settings) ? ['value' => $settings[$name]] : null;
                }
                add_option('${BACKUP_OPTION}', $backup, '', false);
            }

            give_update_option('paystack_test_public_key', ${phpString(publicKey)});
            give_update_option('paystack_test_secret_key', ${phpString(secretKey)});
            give_update_option('gateways', array_merge((array) give_get_option('gateways', []), ['${PAYSTACK}' => 1]));
            give_update_option('gateways_v3', array_merge((array) give_get_option('gateways_v3', []), ['${PAYSTACK}' => 1]));
            give_update_option('test_mode', 'enabled');
            give_update_option('currency', '${CURRENCY}');
        } catch (\\Throwable $e) {
            // The class and message only: a stack trace prints the arguments, and one of them is the key.
            fwrite(STDERR, get_class($e) . ': ' . $e->getMessage() . PHP_EOL);
            exit(1);
        }`,
        [publicKey, secretKey]
    );

    return () => {
        wp(
            'eval',
            `$backup = get_option('${BACKUP_OPTION}');
            if (is_array($backup)) {
                foreach ($backup as $name => $saved) {
                    $saved ? give_update_option($name, $saved['value']) : give_delete_option($name);
                }
                delete_option('${BACKUP_OPTION}');
            }`
        );
    };
}

/**
 * Connects the Paystack test account from the environment. Returns the restore `usePaystackKeys()`
 * gives.
 */
export function connectPaystackSandbox(): () => void {
    const {publicKey, secretKey} = sandboxAccount();

    return usePaystackKeys(publicKey, secretKey);
}

/**
 * Pays on Paystack's hosted checkout, where the gateway sends the donor's whole window, and waits for
 * Paystack to send them back to the site.
 *
 * Test mode lists Paystack's public test cards to pick from, and simulates mobile money with a test
 * number and provider already filled in, so no card or phone number is typed. Coming back runs the
 * add-on's return route, which verifies the transaction with Paystack's verify endpoint and sets the
 * donation's status from its answer: that is what completes the donation here, not a webhook, which
 * could not reach a local site.
 */
export async function payOnPaystackCheckout(page: Page, method: 'card' | 'mobile money'): Promise<void> {
    const step = method === 'card' ? 'Pay with a Paystack test card' : 'Pay with Paystack test mobile money';

    return test.step(step, async () => {
        await page.waitForURL(/checkout\.paystack\.com/, {timeout: 60_000});

        /*
         * The page Paystack sends the donor back to can keep loading for a long time, so arriving is
         * enough; the receipt is waited for on its own. The callers submit before calling this, so the
         * page may already be on Paystack and its URL says nothing about the site. Leaving Paystack is the
         * way back.
         */
        const returned = page.waitForURL((url) => !/paystack\.com?$/.test(url.hostname), {
            timeout: 90_000,
            waitUntil: 'commit',
        });

        if (method === 'card') {
            // A subscription can only be paid by card, so its checkout hides the payment method menu.
            await page.getByTestId('transaction-amount').waitFor();
            const cardNav = page.getByTestId('nav-item-card');
            if (await cardNav.isVisible()) {
                await cardNav.click();
            }
            // The first test card is the one that succeeds.
            await page.getByTestId('testCard-0').click();
            await page.getByTestId('testCardsPaymentButton').click();
        } else {
            await page.getByTestId('nav-item-mobile_money').click();
            await page.getByTestId('mobileMoneyConfirmButton').click();

            /*
             * Test mode settles the payment by itself after a few seconds and sends the donor back,
             * which can happen before or while the "I've completed the payment" button is clicked. So
             * the click races the return, and a click cut short by it falls back to waiting for it.
             */
            const clicked = page.getByTestId('mobile_money_complete').click({timeout: 30_000});
            await Promise.race([returned, clicked.catch(() => returned)]);
        }

        await returned;
    });
}

/**
 * A donor no earlier run has used. The v2 forms refuse digits in a name, so the last name is made
 * unique with letters. Paystack refuses an email on the reserved .test domain, so the address is on
 * example.com, as Ghost Inspector's were.
 */
export function newDonor(): Donor {
    const id = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const letters = id.replace(/\d/g, (digit) => 'abcdefghij'[Number(digit)]);

    return {firstName: 'Paystack', lastName: `Donor ${letters}`, email: `paystack-${id}@example.com`};
}

/**
 * Picks Paystack on a v2 form and fills the donor's details. Picking a gateway reloads every field
 * below the amount, so it comes first. A gateway that is already the selected one is not reloaded,
 * so nothing is waited for then.
 */
export async function choosePaystackOnLegacyForm(page: Page, donor: Donor): Promise<void> {
    return test.step('Choose Paystack and fill in the donor details', async () => {
        const gateway = page.locator(`#give-gateway-option-${PAYSTACK}`);
        const selected = await page.locator(`input[name="payment-mode"][value="${PAYSTACK}"]`).isChecked();
        if (!selected && (await gateway.isVisible())) {
            const reloaded = page.waitForResponse((response) => response.url().includes(`payment-mode=${PAYSTACK}`));
            await gateway.click();
            await reloaded;
        }
        await expect(page.locator('input[name="give-gateway"]')).toHaveValue(PAYSTACK);

        await fillLegacyDonorDetails(page, donor);
    });
}

export type DonationRecord = {id: number; status: string; gatewayId: string; currency: string; subscriptionId: number};

/**
 * The latest donation to `formId`, read off the model: the status and gateway a person checks on the
 * donation's admin screen, and the subscription it started, if any.
 */
export function latestDonation(formId: number): DonationRecord {
    return JSON.parse(
        wp(
            'eval',
            `global $wpdb;
            $id = $wpdb->get_var($wpdb->prepare("SELECT donation_id FROM {$wpdb->donationmeta} WHERE meta_key = '_give_payment_form_id' AND meta_value = %d ORDER BY donation_id DESC LIMIT 1", ${formId}));
            $donation = $id ? \\Give\\Donations\\Models\\Donation::find((int) $id) : null;
            echo json_encode($donation ? [
                'id' => $donation->id,
                'status' => $donation->status->getValue(),
                'gatewayId' => $donation->gatewayId,
                'currency' => $donation->amount->getCurrency()->getCode(),
                'subscriptionId' => (int) $donation->subscriptionId,
            ] : null);`
        )
    );
}
