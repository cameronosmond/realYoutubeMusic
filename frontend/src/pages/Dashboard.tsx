import { useState } from "react";
import { useNavigate, useParams, Link } from "react-router-dom";
import FadeContent from "../components/FadeContent";
import { FourSquare } from "react-loading-indicators";

interface Song {
  title: string;
  playlistTitle: string;
  youtubeId?: string;
  thumbnailUrl?: string;
}

interface SearchResult {
  songs: Song[];
  stale: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function Dashboard() {
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const apiUrl = import.meta.env.VITE_API_URL;
  const navigate = useNavigate();
  const { encoded } = useParams<{ encoded: string }>();

  const pollSearch = async (
    artistNameLower: string,
    attempt = 1,
  ): Promise<SearchResult | null> => {
    const maxRetries = 15;
    const baseDelay = 1500;

    const res = await fetch(`${apiUrl}/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        artistName: artistNameLower,
        encoded,
      }),
    });

    if (res.status === 401) {
      navigate("/", {
        state: { error: "Your session or library cache expired. Please sign in again." },
      });
      return null;
    }

    if (res.status === 503) {
      const data = await res.json().catch(() => ({}));
      throw new Error(
        data.error || "YouTube sync failed temporarily. Please sign in again to retry.",
      );
    }

    if (res.status === 202) {
      if (attempt > maxRetries) {
        throw new Error("Sync timeout: Background process took too long.");
      }
      const delay = Math.min(baseDelay * Math.pow(1.5, attempt - 1), 5000);
      console.log(
        `Library is syncing. Polling again in ${delay}ms... (Attempt ${attempt})`,
      );

      await sleep(delay);
      return pollSearch(artistNameLower, attempt + 1);
    }

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Search failed with status ${res.status}.`);
    }

    const data = await res.json();
    if (Array.isArray(data)) {
      return { songs: data, stale: false };
    }
    return {
      songs: data.songs ?? [],
      stale: Boolean(data.stale),
    };
  };

  const getSongs = async (formData: FormData) => {
    const artistName = formData.get("artistName") as string;
    const artistNameLower = artistName.toLowerCase();
    setErrorMessage(null);

    try {
      const result = await pollSearch(artistNameLower);
      setLoading(false);

      if (!result) return; // Handled by 401 redirect to Login
      navigate(`/songs/${encoded}/${artistName}`, {
        state: { songs: result.songs, stale: result.stale },
      });
    } catch (error) {
      console.error(error);
      setLoading(false);
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Something went wrong while searching. Please try again.",
      );
    }
  };

  return (
    <>
      <Link to={`/`}>
        <h2 className="backText">⬅️ Back to Login</h2>
      </Link>
      <FadeContent
        blur={true}
        duration={1000}
        easing="ease-out"
        initialOpacity={0}>
        {loading ? (
          <FourSquare
            color="rgba(255, 255, 255, 0.87)"
            size="large"
            text="Loading"
            textColor="rgba(255, 255, 255, 0.87)"
          />
        ) : (
          <>
            <h1>Dashboard</h1>
            <form
              id="form"
              action={(formData: FormData) => {
                setLoading(true);
                setErrorMessage(null);
                getSongs(formData);
              }}>
              <input
                id="textInput"
                name="artistName"
                placeholder="Enter artist name..."
              />
              <button id="searchButton" type="submit">
                Search
              </button>
            </form>
            {errorMessage && (
              <div role="alert" style={{ color: "#ff6b6b", marginTop: "1rem" }}>
                <p>{errorMessage}</p>
                <button type="button" onClick={() => navigate("/")}>
                  Back to Login
                </button>
              </div>
            )}
          </>
        )}
      </FadeContent>
    </>
  );
}

export default Dashboard;
