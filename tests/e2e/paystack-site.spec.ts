import {createHmac, randomBytes} from 'crypto';
import type {APIRequestContext} from '@playwright/test';
import {expect, test} from '@wordpress/e2e-test-utils-playwright';
import {createCampaignWithForm} from '@givewp/e2e-utils/campaign';
import {donationForm, fillDonorDetails, waitForForm} from '@givewp/e2e-utils/donation-form';
import {createLegacyForm} from '@givewp/e2e-utils/legacy-form';
import {wp} from '@givewp/e2e-utils/wp-cli';
import {choosePaystackOnLegacyForm, newDonor, PAYSTACK, usePaystackKeys} from './paystack';

/**
 * What the Paystack add-on does on the site itself, which needs no Paystack account and so runs on
 * every pull request: the gateway on both form generations, and the webhook listener.
 *
 * Paystack signs each webhook with the account's secret key, and the listener trusts only an event
 * whose signature matches the key the site stores. A made-up key stands in for a real one here, and
 * the events are signed with it in the shape Paystack sends them.
 */

// Not a credential: a key made up for this run, which Paystack has never seen.
const SECRET_KEY = `sk_test_e2e_${randomBytes(12).toString('hex')}`;

const EXPLANATION = 'Make your donation quickly and securely with Paystack';

let restoreSettings: (() => void) | undefined;

test.beforeAll(() => {
    restoreSettings = usePaystackKeys('pk_test_e2e', SECRET_KEY);
});

test.afterAll(() => {
    restoreSettings?.();
});

test.describe('Paystack on donation forms', () => {
    // The donor is the public, not the admin the suite logs in as.
    test.use({storageState: {cookies: [], origins: []}});

    test('offers Paystack on a v3 form with its explanation for the donor', async ({page, requestUtils}) => {
        const {formId} = await createCampaignWithForm(requestUtils);

        await test.step('Open the form', async () => {
            await page.goto(`/?post_type=give_forms&p=${formId}`);
        });

        const form = donationForm(page);
        await waitForForm(form);

        await test.step('Fill in the form and choose Paystack', async () => {
            await form.getByRole('button', {name: 'Donate now'}).click();
            await fillDonorDetails(form);
            await form.getByRole('button', {name: 'Continue'}).click();

            await form.locator(`input[type="radio"][value="${PAYSTACK}"]`).check();
        });

        await test.step('Paystack shows its explanation and the donor can donate', async () => {
            await expect(form.getByText(EXPLANATION)).toBeVisible();
            await expect(form.getByRole('button', {name: 'Donate now'})).toBeEnabled();
        });
    });

    test('offers Paystack on a v2 form with its explanation for the donor', async ({page}) => {
        const {formId} = createLegacyForm({template: 'legacy'});

        await test.step('Open the form', async () => {
            await page.goto(`/?post_type=give_forms&p=${formId}`);
        });

        await choosePaystackOnLegacyForm(page, newDonor());

        await test.step('Paystack shows its explanation and the donor can donate', async () => {
            await expect(page.getByText(EXPLANATION)).toBeVisible();
            await expect(page.locator('#give-purchase-button')).toBeEnabled();
        });
    });
});

test.describe('Paystack webhooks', () => {
    // A donation records its revenue against a form, so these donations need one.
    let formId: number;

    test.beforeAll(() => {
        ({formId} = createLegacyForm());
    });

    /**
     * A Paystack donation as the return route leaves it, with `status`. `transactionId` is the
     * Paystack transaction the return route saves on the donation; without it the donation is one
     * whose donor never came back, which has only the reference the transaction was started with.
     * Returns the donation's id and that reference.
     */
    function createPaystackDonation(status: 'pending' | 'processing', transactionId = ''): {id: number; reference: string} {
        return JSON.parse(
            wp(
                'eval',
                `$donor = \\Give\\Donors\\Models\\Donor::create([
                    'name' => 'Paystack Webhook', 'firstName' => 'Paystack', 'lastName' => 'Webhook',
                    'email' => 'paystack-webhook' . time() . rand(100, 999) . '@example.test',
                ]);
                $donation = \\Give\\Donations\\Models\\Donation::create([
                    'type' => \\Give\\Donations\\ValueObjects\\DonationType::SINGLE(),
                    'status' => new \\Give\\Donations\\ValueObjects\\DonationStatus('${status}'),
                    'mode' => \\Give\\Donations\\ValueObjects\\DonationMode::TEST(),
                    'gatewayId' => '${PAYSTACK}',
                    'gatewayTransactionId' => '${transactionId}',
                    'amount' => \\Give\\Framework\\Support\\ValueObjects\\Money::fromDecimal('10.00', 'GHS'),
                    'donorId' => $donor->id,
                    'firstName' => 'Paystack', 'lastName' => 'Webhook', 'email' => $donor->email,
                    'formId' => ${formId},
                ]);
                // The reference the gateway starts a Paystack transaction with, as createPayment() saves it.
                give_update_payment_meta($donation->id, '_give_paystack_reference', $donation->purchaseKey);
                echo json_encode(['id' => $donation->id, 'reference' => $donation->purchaseKey]);`
            )
        );
    }

    function donationStatus(id: number): string {
        return wp('eval', `echo \\Give\\Donations\\Models\\Donation::find(${id})->status->getValue();`);
    }

    /**
     * Posts `event` to the listener the add-on's settings tell site owners to point Paystack at,
     * signed the way Paystack signs it: an HMAC-SHA512 of the body with the secret key.
     *
     * The listener queues what the event changes as a background action, which wp-env's loopback
     * requests cannot start, so the queued actions are run over WP-CLI as WP-Cron would. They are
     * looked up and run one by one rather than with `wp action-scheduler run --group`, which fails
     * while a new site's Action Scheduler has not finished moving to its own tables, and whenever
     * nothing has been queued in the group yet, as after an event the listener refused.
     */
    async function deliverEvent(request: APIRequestContext, event: object, secretKey = SECRET_KEY) {
        const listener = new URL(
            wp('eval', `echo \\GivePaystack\\Paystack\\Gateway\\PaystackGateway::webhook()->getNotificationUrl();`)
        );
        const body = JSON.stringify(event);

        const response = await request.post(`/${listener.search}`, {
            data: body,
            headers: {
                'Content-Type': 'application/json',
                'X-Paystack-Signature': createHmac('sha512', secretKey).update(body).digest('hex'),
            },
            failOnStatusCode: false,
        });

        wp(
            'eval',
            `foreach (as_get_scheduled_actions(['group' => 'givewp-payment-gateway-${PAYSTACK}', 'status' => ActionScheduler_Store::STATUS_PENDING, 'date' => gmdate('Y-m-d H:i:s'), 'per_page' => -1], 'ids') as $id) {
                ActionScheduler::runner()->process_action($id, 'WP CLI');
            }`
        );

        return response;
    }

    /*
     * Mobile money and bank transfers can still be settling when the donor comes back, so the
     * return route leaves the donation processing and Paystack's charge.success completes it later.
     */
    test('completes a processing donation when Paystack sends a signed charge.success', async ({request}) => {
        const {transactionId, id, reference} = await test.step('Record a processing Paystack donation', async () => {
            const transactionId = `${Date.now()}`;

            return {transactionId, ...createPaystackDonation('processing', transactionId)};
        });

        await test.step('Paystack sends a signed charge.success event', async () => {
            const response = await deliverEvent(request, {
                event: 'charge.success',
                data: {id: Number(transactionId), reference, status: 'success', amount: 1000, currency: 'GHS'},
            });

            expect(response.status()).toBe(200);
        });

        await test.step('The donation is completed', async () => {
            // A completed donation is stored with the status "publish".
            expect(donationStatus(id)).toBe('publish');
        });
    });

    test('refuses an event that is not signed with the site’s secret key', async ({request}) => {
        const {transactionId, id, reference} = await test.step('Record a processing Paystack donation', async () => {
            const transactionId = `${Date.now()}`;

            return {transactionId, ...createPaystackDonation('processing', transactionId)};
        });

        const response = await test.step('Send a charge.success event signed with another key', async () => {
            return deliverEvent(
                request,
                {event: 'charge.success', data: {id: Number(transactionId), reference, status: 'success'}},
                `sk_test_e2e_other_${randomBytes(12).toString('hex')}`
            );
        });

        await test.step('The event is refused and the donation stays processing', async () => {
            expect(response.ok()).toBe(false);
            expect(await response.text()).toContain('Unauthorized request');
            expect(donationStatus(id)).toBe('processing');
        });
    });

    /*
     * Checked against a real test payment whose donor never came back: Paystack's charge.success
     * carries the reference the add-on saved as `data.reference`, but the listener looks the
     * donation up by `data.id`, the transaction id, which only the return route saves.
     */
    test('completes the donation of a donor who never came back from Paystack', async ({request}) => {
        test.fixme(
            true,
            'The listener finds the donation by Paystack transaction id, which is saved only when the donor returns, so this donation stays pending'
        );

        const {id, reference} = await test.step('Record a pending Paystack donation', async () => {
            return createPaystackDonation('pending');
        });

        await test.step('Paystack sends a signed charge.success event', async () => {
            await deliverEvent(request, {
                event: 'charge.success',
                data: {id: Date.now(), reference, status: 'success', amount: 1000, currency: 'GHS'},
            });
        });

        await test.step('The donation is completed', async () => {
            expect(donationStatus(id)).toBe('publish');
        });
    });
});
