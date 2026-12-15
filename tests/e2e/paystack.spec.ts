import type {Page} from '@playwright/test';
import {expect, RequestUtils, test} from '@wordpress/e2e-test-utils-playwright';
import {createCampaignWithForm} from '@givewp/e2e-utils/campaign';
import {amountBlock} from '@givewp/e2e-utils/donation-level';
import {donationForm, expectReceipt, fillDonorDetails, waitForForm} from '@givewp/e2e-utils/donation-form';
import {readSubscription} from '@givewp/e2e-utils/donor-dashboard';
import {editForm} from '@givewp/e2e-utils/form';
import {createLegacyForm} from '@givewp/e2e-utils/legacy-form';
import {adminInNewBrowser} from '@givewp/e2e-utils/user';
import {isPluginActive} from '@givewp/e2e-utils/wp-cli';
import {
    choosePaystackOnLegacyForm,
    connectPaystackSandbox,
    hasPaystackSandbox,
    latestDonation,
    newDonor,
    PAYSTACK,
    payOnPaystackCheckout,
    RECURRING_MISSING,
    SANDBOX_MISSING,
} from './paystack';

/**
 * Donations paid through Paystack's test mode, on v3 forms and on the Legacy v2 template, one-time
 * and, with the Recurring add-on, monthly.
 *
 * The site starts a transaction with the stored secret key and sends the donor to Paystack's hosted
 * checkout, and the donation is settled when Paystack sends them back: the return route verifies
 * the transaction with Paystack and sets the status from its answer. A key Paystack refuses, a
 * return URL that no longer verifies, or a subscription plan Paystack will not create all show up
 * here and nowhere else. Without a Paystack test account the whole file skips.
 */
test.skip(!hasPaystackSandbox, SANDBOX_MISSING);

test.use({
    // The donor is the public, not the admin the suite logs in as.
    storageState: {cookies: [], origins: []},
    /*
     * No key reaches the browser, but Paystack's checkout shows the account's business name, and
     * nothing from a run with a real account goes into an artifact: no trace, screenshot or video.
     */
    trace: 'off',
    screenshot: 'off',
    video: 'off',
});

// A round trip to Paystack's checkout and back, and a plan created on Paystack for a subscription.
test.describe.configure({timeout: 180_000});

let restoreSettings: (() => void) | undefined;

test.beforeAll(() => {
    restoreSettings = connectPaystackSandbox();
});

test.afterAll(() => {
    restoreSettings?.();
});

/**
 * A v3 form, monthly only when `recurring`: one billing period and no one-time option makes the
 * donation recurring without a choice.
 */
async function createV3Form(requestUtils: RequestUtils, {recurring = false} = {}): Promise<number> {
    const {formId} = await createCampaignWithForm(requestUtils);

    if (recurring) {
        await test.step('Make the form take monthly donations only', async () => {
            await editForm(requestUtils, formId, (form) => {
                Object.assign(amountBlock(form).attributes, {
                    recurringEnabled: true,
                    recurringBillingPeriodOptions: ['month'],
                    recurringEnableOneTimeDonations: false,
                });
            });
        });
    }

    return formId;
}

/**
 * Takes a v3 form to Paystack's checkout, pays there and returns to the receipt. Returns the email
 * the donation used.
 */
async function donateOnV3Form(page: Page, formId: number, method: 'card' | 'mobile money'): Promise<string> {
    const email = await test.step('Open the form and donate with Paystack', async () => {
        await page.goto(`/?post_type=give_forms&p=${formId}`);

        const form = donationForm(page);
        await waitForForm(form);

        await form.getByRole('button', {name: 'Donate now'}).click();

        await fillDonorDetails(form);
        // The default donor's address is on .test, which Paystack refuses.
        const {email} = newDonor();
        await form.getByLabel('Email Address').fill(email);
        await form.getByRole('button', {name: 'Continue'}).click();

        await form.locator(`input[type="radio"][value="${PAYSTACK}"]`).check();
        await form.getByRole('button', {name: 'Donate now'}).click();

        return email;
    });

    await payOnPaystackCheckout(page, method);

    // The default form asks 10 in the site's currency, which here is cedis.
    await expectReceipt(donationForm(page), '10.00', email);

    return email;
}

/**
 * Takes the Legacy template to Paystack's checkout, pays there and returns to the receipt. The
 * template renders inline, so its fields are on the page itself.
 */
async function donateOnLegacyForm(page: Page, formId: number, method: 'card' | 'mobile money', {recurring = false} = {}) {
    await test.step('Open the form', async () => {
        await page.goto(`/?post_type=give_forms&p=${formId}`);
    });

    await choosePaystackOnLegacyForm(page, newDonor());

    await test.step(recurring ? 'Make the donation monthly and donate' : 'Donate', async () => {
        if (recurring) {
            await page.locator('input[name="give-recurring-period"]').check();
        }

        await page.locator('#give-purchase-button').click();
    });

    await payOnPaystackCheckout(page, method);

    await test.step('The form shows the payment is complete', async () => {
        await expect(page.locator('.give_notice')).toContainText('Payment Complete: Thank you for your donation.', {
            timeout: 30_000,
        });
    });
}

test.describe('Paystack on v2 forms', () => {
    // Ports Ghost Inspector: "Paystack V2 one-time donation"
    test('Paystack V2 one-time donation: pays with mobile money on the Legacy template', async ({page}) => {
        const {formId} = createLegacyForm({template: 'legacy'});

        await donateOnLegacyForm(page, formId, 'mobile money');

        await test.step('The donation is completed through Paystack', async () => {
            const donation = latestDonation(formId);
            expect(donation.gatewayId).toBe(PAYSTACK);
            // A completed donation is stored with the status "publish".
            expect(donation.status).toBe('publish');
            expect(donation.subscriptionId).toBe(0);
        });
    });

    // Ports Ghost Inspector: "Paystack V2 recurring donation"
    test('Paystack V2 recurring donation: the donor makes it monthly and pays with a test card', async ({page}) => {
        test.skip(!isPluginActive('give-recurring'), RECURRING_MISSING);

        // The donor's choice of a monthly donation, the checkbox Ghost Inspector ticked.
        const {formId} = createLegacyForm({
            template: 'legacy',
            meta: {
                _give_recurring: 'yes_donor',
                _give_period_functionality: 'admin_choice',
                _give_period: 'month',
                _give_period_interval: '1',
                _give_times: '0',
                _give_checkbox_default: 'no',
            },
        });

        await donateOnLegacyForm(page, formId, 'card', {recurring: true});

        await test.step('The donation is completed with an active subscription', async () => {
            const donation = latestDonation(formId);
            expect(donation.gatewayId).toBe(PAYSTACK);
            expect(donation.status).toBe('publish');
            expect(donation.subscriptionId, 'The donation should have started a subscription').toBeGreaterThan(0);
            expect(readSubscription(donation.subscriptionId).status).toBe('active');
        });
    });
});

test.describe('Paystack on v3 forms', () => {
    // Ports Ghost Inspector: "Paystack V3 one-time donation (needs repair)"
    test('Paystack V3 one-time donation: pays with mobile money', async ({page, requestUtils}) => {
        const formId = await createV3Form(requestUtils);

        await donateOnV3Form(page, formId, 'mobile money');

        await test.step('The donation is completed through Paystack in cedis', async () => {
            const donation = latestDonation(formId);
            expect(donation.gatewayId).toBe(PAYSTACK);
            expect(donation.status).toBe('publish');
            expect(donation.currency).toBe('GHS');
        });
    });

    // Ports Ghost Inspector: "Paystack V3 recurring donation"
    test('Paystack V3 recurring donation: pays a monthly donation with a test card', async ({page, requestUtils}) => {
        test.skip(!isPluginActive('give-recurring'), RECURRING_MISSING);

        const formId = await createV3Form(requestUtils, {recurring: true});

        await donateOnV3Form(page, formId, 'card');

        await test.step('The donation is completed with an active subscription', async () => {
            const donation = latestDonation(formId);
            expect(donation.gatewayId).toBe(PAYSTACK);
            expect(donation.status).toBe('publish');
            expect(donation.subscriptionId, 'The donation should have started a subscription').toBeGreaterThan(0);
            expect(readSubscription(donation.subscriptionId)).toEqual({status: 'active', amount: '10.00'});
        });
    });

    /*
     * The refund goes out to Paystack from the donation's admin screen, and the donation is marked
     * refunded only when Paystack accepts it, so a refunded status here is Paystack's answer.
     */
    test('refunds a donation from its admin screen', async ({page, browser, requestUtils}) => {
        const formId = await createV3Form(requestUtils);

        await donateOnV3Form(page, formId, 'card');

        await test.step('Refund the donation from its admin screen', async () => {
            const {id} = latestDonation(formId);

            // The suite's own admin session, which this file's donors leave out.
            const context = await adminInNewBrowser(browser);
            const admin = await context.newPage();

            try {
                await admin.goto(
                    `/wp-admin/edit.php?post_type=give_forms&page=give-payment-history&id=${id}&tab=overview`
                );

                const save = admin.getByRole('button', {name: 'Save changes'});
                await expect(save).toBeVisible({timeout: 20_000});

                // The menu beside Save changes is an unlabelled button of dots.
                await save.locator('xpath=following-sibling::button').click();
                await admin.getByRole('link', {name: 'Refund'}).click();
                // The details screen opens the refund dialog twice, one over the other; the top one takes the click.
                await admin
                    .getByRole('dialog', {name: 'Refund Donation'})
                    .last()
                    .getByRole('button', {name: 'Refund Donation'})
                    .click();

                await expect(admin.getByText('Refund completed successfully')).toBeVisible({timeout: 30_000});
            } finally {
                await context.close();
            }
        });

        await test.step('The donation is refunded', async () => {
            expect(latestDonation(formId).status).toBe('refunded');
        });
    });
});
