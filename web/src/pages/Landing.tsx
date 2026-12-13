import {
  ArrowLeft,
  ArrowRight,
  Globe2,
  Heart,
  MapPin,
  Route,
  Smartphone,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { TIP_URL } from "../components/AppHeader";
import { PlanTripDialog } from "../components/PlanTripDialog";

const landscapes = [
  ["iceland", "Iceland", "A river winding through a green canyon"],
  ["kyoto", "Kyoto, Japan", "A hillside street leading to a pagoda"],
  ["lisbon", "Lisbon, Portugal", "A view across Lisbon"],
];

export default function Landing() {
  const [planning, setPlanning] = useState<string | null>(null);
  const [destination, setDestination] = useState("");
  const [slide, setSlide] = useState(0);
  const [photo, place, description] = landscapes[slide];
  return (
    <div className="landing-page">
      <section className="journey-hero" aria-labelledby="journey-title">
        <img className="journey-hero__photo" src={`/images/${photo}.jpg`} alt={description} fetchPriority="high" />
        <div className="journey-hero__shade" />
        <div className="journey-hero__content">
          <span className="journey-eyebrow"><Globe2 size={17} /> TRIP PLANNER FOR WEB &amp; iOS</span>
          <h1 id="journey-title">Less planning.<br /><em>More out there.</em></h1>
          <p>Map your stops, organize each day, and split costs with friends. All in one free trip planner.</p>
          <form className="trip-start" onSubmit={(event) => {
            event.preventDefault();
            setPlanning(destination.trim());
          }}>
            <MapPin size={22} aria-hidden="true" />
            <input aria-label="Destination" placeholder="Where to?" value={destination}
              onChange={(event) => setDestination(event.target.value)} />
            <button className="button journey-primary">Plan a trip <ArrowRight size={18} /></button>
          </form>
          <span className="journey-hero__note">No account needed</span>
        </div>
        <div className="journey-hero__bottom">
          <a href="#in-your-pocket"><Smartphone size={17} /> Explore the iOS app</a>
          <div className="landscape-controls">
            <span aria-live="polite"><MapPin size={15} /> {place}</span>
            <button aria-label="Previous photo" onClick={() => setSlide((slide + landscapes.length - 1) % landscapes.length)}><ArrowLeft size={18} /></button>
            <button aria-label="Next photo" onClick={() => setSlide((slide + 1) % landscapes.length)}><ArrowRight size={18} /></button>
          </div>
        </div>
      </section>

      <section
        className="journey-section destination-section"
        id="made-for-the-journey"
      >
        <div className="journey-section__heading">
          <div>
            <p className="journey-kicker">DESTINATIONS</p>
            <h2>Where to next?</h2>
          </div>
          <Link className="text-link" to="/guides">Browse guides <ArrowRight size={16} /></Link>
        </div>
        <div className="destination-grid">
          {[
            ["kyoto", "Kyoto", "Slow mornings. A thousand little discoveries."],
            ["lisbon", "Lisbon", "Follow the light. Take the next tram."],
            [
              "alps",
              "The Alps",
              "A fresh perspective, a little further up.",
            ],
          ].map(([image, title, copy]) => (
            <button
              className="destination-card"
              key={image}
              onClick={() => setPlanning(title)}
            >
              <img
                src={`/images/${image}.jpg`}
                alt={
                  title === "The Alps"
                    ? "Dramatic mountain peaks beneath an open sky"
                    : `A view of ${title}`
                }
                loading="lazy"
              />
              <span className="destination-card__arrow">
                <ArrowRight size={19} />
              </span>
              <span className="destination-card__copy">
                <span>PLAN A TRIP</span>
                <strong>{title}</strong>
                <small>{copy}</small>
              </span>
            </button>
          ))}
        </div>
      </section>

      <section className="pocket-section" id="in-your-pocket">
        <div className="pocket-section__phones">
          <Phone
            screen="ios-home-light"
            alt="Wanderer iOS Trips home with the Kyoto demo trip"
          />
          <Phone
            screen="ios-planner-dark"
            alt="Wanderer iOS planner in dark appearance"
          />
        </div>
        <div className="pocket-section__copy">
          <p className="journey-kicker">BIG ADVENTURES. POCKET-SIZED.</p>
          <h2>
            Your whole trip.
            <br />
            Right here.
          </h2>
          <p>
            A day-by-day itinerary, the places you can’t miss, and a map that
            brings it all together. Plan on the big screen. Take Wanderer along
            for the ride.
          </p>
          <div className="pocket-features">
            <span>
              <Route size={20} /> Every day, your way
            </span>
            <span>
              <MapPin size={20} /> The route comes together
            </span>
            <span>
              <Heart size={20} /> Shared plans. Your own detours.
            </span>
          </div>
          <div className="journey-actions">
            <button
              className="button button--primary button--large"
              onClick={() => setPlanning(destination.trim())}
            >
              Start on the web <ArrowRight size={17} />
            </button>
            <a
              className="text-link"
              href="https://github.com/yoink-labs/Wanderer"
              target="_blank"
              rel="noreferrer"
            >
              Follow the iOS beta <ArrowRight size={15} />
            </a>
          </div>
          <small className="beta-note">
            Made for iPhone. Currently in TestFlight beta.
          </small>
        </div>
      </section>

      <section className="journey-outro">
        <img
          src="/images/bali.jpg"
          alt="Lush green landscape and water in Bali"
          loading="lazy"
        />
        <div>
          <p className="journey-eyebrow">GO SOMEWHERE THAT STAYS WITH YOU</p>
          <h2>
            The best part
            <br />
            is still out there.
          </h2>
          <div className="journey-actions">
            <button
              className="button journey-primary"
              onClick={() => setPlanning(destination.trim())}
            >
              Let’s make a plan <ArrowRight size={18} />
            </button>
            <Link className="button journey-secondary" to="/guides">
              Find some inspiration
            </Link>
          </div>
        </div>
      </section>
      <footer className="journey-footer">
        <div>
          <strong>Wanderer</strong>
          <p>Made for the journey, by Yoink Labs.</p>
        </div>
        <p>
          Open source. Free to use.
          <br />
          Tips are optional and unlock nothing. Never a paywall.
        </p>
        <div>
          <a
            href="https://github.com/yoink-labs/Wanderer"
            target="_blank"
            rel="noreferrer"
          >
            Explore the source <ArrowRight size={14} />
          </a>
          <Link to="/sign-in">
            Sign in to Wanderer <ArrowRight size={14} />
          </Link>
          <a href="/images/CREDITS.md">Photography credits</a>
          <Link to="/privacy">Privacy policy</Link>
          <a href={TIP_URL}>
            Tip the devs <ArrowRight size={14} />
          </a>
        </div>
      </footer>
      {planning !== null && (
        <PlanTripDialog open initialDestination={planning} onClose={() => setPlanning(null)} />
      )}
    </div>
  );
}

export function Phone({
  screen,
  alt,
  priority = false,
}: {
  screen: string;
  alt: string;
  priority?: boolean;
}) {
  return (
    <div className="device-frame">
      <img
        src={`/images/app/${screen}.webp`}
        alt={alt}
        width={604}
        height={1312}
        loading={priority ? "eager" : "lazy"}
      />
      <span className="device-frame__island" aria-hidden="true" />
    </div>
  );
}
