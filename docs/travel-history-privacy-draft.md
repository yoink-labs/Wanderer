# Travel history privacy changes for review

Wanderer's current privacy policy says the app never asks for access to the photo
library as a whole. Review the following draft language before releasing Travel
History.

- Import from Photos asks for permission to read the library. You can grant access
  to selected photos or to the full library. Wanderer uses timestamps and location
  metadata from the photos you allow to suggest visits. Matching happens on your
  device. Wanderer does not upload the photos, their coordinates, or their asset IDs.
- Wanderer stores dated visits, destination lists, and passport issuing countries
  on your device. It does not ask for passport numbers or scans. Deleting your
  account from the device clears that account's local travel history on the device.
  You can delete individual visits and lists in History.
- If you connect with a friend using a one-use invite code, both of you can see
  each other's display name. Travel details are private by default. If you choose
  to publish travel details, Cloudflare stores the countries, day totals, or country
  stays and dates you selected. Connected friends can see those published details
  until you stop sharing or remove the connection. Friend records and published
  details are removed when an account is deleted.
- Capital-city weather uses Open-Meteo and sends the capital's coordinates.
  Opening the IATA Travel Centre leaves the app so you can enter your own details.
- You can share an image of your map using the iOS share sheet. Your chosen
  recipient gets the highlighted countries and summary counts shown on the image.
