import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const client = new DynamoDBClient({ region: "us-east-1" });
const ddb = DynamoDBDocumentClient.from(client);

// helper function to split array into chunks of 25 for DDB BatchWriteItem
const chunkArray = (arr, size) => {
    return Array.from({ length: Math.ceil(arr.length / size) }, (v, i) =>
        arr.slice(i * size, i * size + size)
    );
};

export const handler = async (event) => {
    const TABLE_NAME = process.env.TABLE_NAME;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const { userId, refreshToken, access_token: eventAccessToken } = event;

    if (!userId) {
        console.error("Missing userId in event payload.");
        return; 
    }

    try {
        let access_token = eventAccessToken;
        let effectiveRefreshToken = refreshToken;

        // Only hit DynamoDB + Google's token endpoint if no fresh access_token was passed in
        if (!access_token) {
            if (!effectiveRefreshToken) {
                const metaRes = await ddb.send(
                    new GetCommand({
                        TableName: TABLE_NAME,
                        Key: { user_id: userId, sk: "meta" },
                    })
                );
                effectiveRefreshToken = metaRes.Item?.refresh_token;
            }

            if (!effectiveRefreshToken) {
                throw new Error("invalid_grant: No refresh token found for user.");
            }

            const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                    client_id: clientId,
                    client_secret: clientSecret,
                    refresh_token: effectiveRefreshToken,
                    grant_type: "refresh_token",
                }),
            });
            const tokenJson = await tokenRes.json();

            if (!tokenRes.ok) {
                throw new Error(`Failed to fetch access token (${tokenJson.error}): ${tokenJson.error_description || tokenJson.error}`);
            }
            access_token = tokenJson.access_token;
        }

        // fetch user's playlists
        const playlistRes = await fetch("https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true&maxResults=50", {
            headers: { Authorization: `Bearer ${access_token}` },
        });
        const playlistJson = await playlistRes.json();

        if (!playlistRes.ok) {
            throw new Error(`Failed to fetch playlists: ${playlistJson.error?.message}`);
        }
        const playlists = playlistJson.items || [];

        // map through all playlists and paginate through all songs
        const allResults = await Promise.all(
            playlists.map(async (playlist) => {
                let mapResult = [];
                const playlistId = playlist.id;
                let nextPageToken = undefined;

                do {
                    const itemsRes = await fetch(`https://www.googleapis.com/youtube/v3/playlistItems?` +
                        new URLSearchParams({
                            part: "snippet",
                            playlistId: playlistId,
                            maxResults: "50",
                            pageToken: nextPageToken || "",
                            access_token: access_token,
                        })
                    );
                
                    const data = await itemsRes.json();
                    if (!itemsRes.ok) {
                        console.error(`Error fetching playlist ${playlistId}:`, data.error?.message);
                        break; // skip rest of this playlist but keep others going
                    }

                    const dataItems = data.items || [];
                    
                    // extract all relevant track data
                    mapResult.push(...dataItems.reduce((acc, item) => {
                        // skip deleted videos or private videos that lack a title
                        if (item.snippet.title && item.snippet.title !== "Private video" && item.snippet.title !== "Deleted video") {
                            const youtubeId = item.snippet.resourceId.videoId;
                            acc.push({
                                sk: `track#${playlistId}#${youtubeId}`,
                                youtubeId,
                                title: item.snippet.title,
                                artist: item.snippet.videoOwnerChannelTitle || "Unknown Artist", 
                                playlistTitle: playlist.snippet.title,
                                thumbnailUrl: item.snippet.thumbnails?.default?.url || ""
                            });
                        }
                        return acc;
                    }, []));
                
                    nextPageToken = data.nextPageToken;
                } while (nextPageToken);

                return mapResult;
            })
        );

        // flatten the array of arrays into one massive list of tracks
        const allTracks = allResults.flat();
        
        // TTL is 7 days from now in seconds
        const expiresAt = Math.floor((Date.now() / 1000) + (7 * 24 * 60 * 60));

        // deduplicate by sort key so duplicate songs in the same playlist don't fail BatchWriteCommand
        const uniqueTracksMap = new Map();
        for (const track of allTracks) {
            uniqueTracksMap.set(track.sk, track);
        }
        const dedupedTracks = Array.from(uniqueTracksMap.values());

        // batch write to DDB
        const chunks = chunkArray(dedupedTracks, 25); // DDB max is 25 items per batch
        
        for (const chunk of chunks) {
            const putRequests = chunk.map(track => ({
                PutRequest: {
                    Item: {
                        user_id: userId,
                        sk: track.sk,
                        youtubeId: track.youtubeId,
                        title: track.title,
                        artist: track.artist,
                        playlistTitle: track.playlistTitle,
                        thumbnailUrl: track.thumbnailUrl,
                        expiresAt: expiresAt
                    }
                }
            }));

            await ddb.send(new BatchWriteCommand({
                RequestItems: {
                    [TABLE_NAME]: putRequests
                }
            }));

            // pause for 75ms between batches to prevent WCU throttling
            await new Promise(resolve => setTimeout(resolve, 75));
        }

        // set sync as complete (preserving existing refresh_token in meta)
        await ddb.send(new UpdateCommand({
            TableName: TABLE_NAME,
            Key: { user_id: userId, sk: "meta" },
            UpdateExpression: "SET syncStatus = :status, lastSyncedAt = :lastSyncedAt",
            ExpressionAttributeValues: {
                ":status": "COMPLETE",
                ":lastSyncedAt": new Date().toISOString(),
            },
        }));

        console.log(`Successfully synced ${dedupedTracks.length} tracks for user ${userId}.`);
        return { statusCode: 200 };
    } catch (error) {
        console.error("Sync Lambda Error:", error);

        const errorCode = error?.response?.data?.error;
        const errorMessage = error?.message || "";
        const isInvalidGrant =
            errorCode === "invalid_grant" || errorMessage.includes("invalid_grant");

        if (isInvalidGrant) {
            console.warn(`Refresh token expired or revoked for user ${userId}. Marking AUTH_REQUIRED.`);
            await ddb.send(
                new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: { user_id: userId, sk: "meta" },
                    UpdateExpression: "SET syncStatus = :status REMOVE refresh_token, lastSyncedAt",
                    ExpressionAttributeValues: {
                        ":status": "AUTH_REQUIRED",
                    },
                })
            );
        } else {
            // Transient failure: mark FAILED but preserve lastSyncedAt so returning users can still use valid cache
            await ddb.send(
                new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: { user_id: userId, sk: "meta" },
                    UpdateExpression: "SET syncStatus = :status",
                    ExpressionAttributeValues: {
                        ":status": "FAILED",
                    },
                })
            );
        }

        throw error;
    }
};