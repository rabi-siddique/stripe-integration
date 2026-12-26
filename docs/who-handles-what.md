# Who handles what: Stripe or us

This is for the v1 flow, `POST /api/v1/checkout`, where the user pays on Stripe's page.

| Stripe handles | We handle |
|---|---|
| The payment page and card form | The Pay button |
| Keeping card details secure | Setting the price |
| Charging the card | Creating the checkout |
| Bank confirmation steps (3D Secure) | Saving the payment in our database |
| Declined cards and trying again | Checking webhooks are genuine and updating the status |
| Stopping one checkout page from being paid twice | **Stopping one purchase from getting two checkout pages** (not done yet) |
